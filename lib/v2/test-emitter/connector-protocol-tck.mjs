// GL-27 P3-b: Deterministic Protocol Contract & Adversarial TCK Emitter for External ToolGate Connectors.
// - transport=http: JDK built-in com.sun.net.httpserver.HttpServer (zero extra jars, Scala 2.12/2.13 portable)
// - transport=sftp: in-process Apache MINA sshd-sftp (% Test scope, zero Docker, virtual temp filesystem)
// - cancelOnClozeNotImplemented: aligns with GL-24 expected-red semantics so verify-v2 stays green while unfilled.

function toPascal(s) {
  return String(s || '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join('');
}

function sampleScalaArg(param, nominalSamples = new Map()) {
  const rt = param?.resolvedType;
  const kind = rt?.kind ?? 'string';
  if (kind === 'record' && rt.typeName && nominalSamples.has(rt.typeName)) return nominalSamples.get(rt.typeName);
  switch (kind) {
    case 'int': return '20261129L';
    case 'bool': return 'true';
    case 'decimal': return 'BigDecimal("100.00")';
    case 'optional': return 'None';
    case 'sequence': return 'Vector.empty';
    case 'map': return 'Map.empty';
    default: return JSON.stringify(`tck-${param?.name || 'arg'}-001`);
  }
}

// Valid nominal-typed sample expressions for record params (exact smart constructor / VO public
// ctor) so TCK invocations compile against strongly-typed ConnectorPort signatures.
function buildNominalSamples(structures) {
  const samples = new Map();
  for (const ex of structures?.exactTypes ?? []) {
    const unit = Array.isArray(ex.units) && ex.units.length > 0 ? JSON.stringify(ex.units[0]) : JSON.stringify('UNIT');
    samples.set(ex.name, ex.form === 'unit-decimal'
      ? `${ex.name}.create(BigDecimal("100.00"), ${unit}).toOption.get`
      : `${ex.name}.create(BigDecimal("100.00")).toOption.get`);
  }
  for (const vo of structures?.valueObjects ?? []) {
    const fields = (vo.fields ?? []).map(f => {
      const t = String(f.type ?? 'String');
      if (/^Int/iu.test(t)) return '0L';
      if (/^Decimal/iu.test(t)) return 'BigDecimal("0.00")';
      if (/^Bool/iu.test(t)) return 'false';
      return JSON.stringify('');
    });
    samples.set(vo.name, `new ${vo.name}(${fields.join(', ')})`);
  }
  return samples;
}

function buildWirePayload(wire, field, codeValue, includeResponseFields = false) {
  const fmt = (wire?.format ?? 'json').toLowerCase();
  const f = field || 'returnCode';
  const v = codeValue || '000000';
  const respFields = includeResponseFields && Array.isArray(wire?.responseFields) ? wire.responseFields : [];
  if (fmt === 'xml') {
    const extraXml = respFields.map(rf => `<${rf}>sample-${rf}</${rf}>`).join('');
    return `<Response><Head><${f}>${v}</${f}></Head><Body><status>${v}</status>${extraXml}</Body></Response>`;
  }
  if (respFields.length === 0) {
    return `{"cd":{"${f}":${JSON.stringify(v)},"results":[{"${f}":${JSON.stringify(v)}}]}}`;
  }
  const extraJson = respFields.map(rf => `,${JSON.stringify(rf)}:${JSON.stringify(`sample-${rf}`)}`).join('');
  return `{"cd":{"${f}":${JSON.stringify(v)},"results":[{"${f}":${JSON.stringify(v)}${extraJson}}]${extraJson}},"${f}":${JSON.stringify(v)}${extraJson}}`;
}

function buildPartialSuccessPayload(wire, field, okCode) {
  const fmt = (wire?.format ?? 'json').toLowerCase();
  const f = field || 'success';
  const ok = okCode || '1';
  if (fmt === 'xml') {
    return `<Response><Head><${f}>${ok}</${f}></Head><Body><results><item><${f}>${ok}</${f}></item><item><${f}>0</${f}></item></results></Body></Response>`;
  }
  return `{"cd":{"results":[{"${f}":${JSON.stringify(ok)}},{"${f}":"0"}]}}`;
}

function buildMalformedPayload(wire) {
  const fmt = (wire?.format ?? 'json').toLowerCase();
  if (fmt === 'xml') return '<Response><Head><returnCode>000000';
  return '{"cd":{"results":[{"success":"1"';
}

function contentTypeFor(wire) {
  const fmt = (wire?.format ?? 'json').toLowerCase();
  if (fmt === 'xml') return 'application/xml; charset=UTF-8';
  return 'application/json; charset=UTF-8';
}

function formatExampleArg(p, v, nominalSamples) {
  const rt = p?.resolvedType;
  if (rt?.kind === 'record' && rt.typeName && nominalSamples.has(rt.typeName)) return nominalSamples.get(rt.typeName);
  if (rt?.kind === 'int') return `${Number(v)}L`;
  if (rt?.kind === 'bool') return v ? 'true' : 'false';
  if (rt?.kind === 'decimal') return `BigDecimal(${JSON.stringify(String(v))})`;
  return JSON.stringify(v == null ? '' : String(v));
}

function emitLocalExampleTests(ec, implClass, lines, nominalSamples) {
  if (!Array.isArray(ec.examples) || ec.examples.length === 0) return;
  ec.examples.forEach((ex, idx) => {
    const argExprs = (ec.params ?? []).map((p, i) => formatExampleArg(p, ex.args[i], nominalSamples)).join(', ');
    const safeLabel = String(ex.label).replace(/"/gu, "'");
    lines.push(`  test("[GL-27:${ec.name}] local example #${idx + 1}: ${safeLabel}") {`);
    lines.push(`    val connector = new ${implClass}()`);
    lines.push(`    val res = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${argExprs}), 2.seconds))`);
    lines.push(`    assert(res == ${ex.expected ? 'true' : 'false'}, s"expected ${ex.expected} for example '${safeLabel}', got $res")`);
    lines.push('  }');
    lines.push('');
  });
}

function resolvePrimaryOutcomeTarget(outcomes, { defaultField, defaultCode, acceptOk = false }) {
  const isOk = o => o.result === 'true' || (acceptOk && o.result === 'ok');
  const primary = outcomes.find(o => isOk(o) && !o.when?.default && o.semantics !== 'idempotent-duplicate')
    || outcomes.find(o => isOk(o) && !o.when?.default);
  return {
    okField: primary?.when?.field || defaultField,
    okCode: primary?.when?.eq ?? primary?.when?.in?.[0] ?? defaultCode,
    idempotentOk: outcomes.filter(o => isOk(o) && o.semantics === 'idempotent-duplicate'),
  };
}

function resolveHttpOutcomeConfig(ec) {
  const pr = ec.protocol;
  const wire = pr.wire ?? { format: 'json', envelope: [], bodyFields: [] };
  const isTyped = Boolean(ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
  const outcomes = Array.isArray(pr.outcomeMapping) ? pr.outcomeMapping : [];
  const { okField, okCode, idempotentOk } = resolvePrimaryOutcomeTarget(outcomes, {
    defaultField: 'returnCode',
    defaultCode: '000000',
    acceptOk: true,
  });
  const timeoutMs = Number.isFinite(pr.timeoutMs) && pr.timeoutMs > 0 ? pr.timeoutMs : 15000;
  return {
    pr,
    ep: pr.endpoint ?? {},
    wire,
    urlKey: pr.endpoint?.urlKey || 'extern.server.url',
    isTyped,
    idempotentOk,
    okField,
    okCode,
    ctype: contentTypeFor(wire),
    okBody: buildWirePayload(wire, okField, okCode, isTyped),
    unknownBody: buildWirePayload(wire, okField, 'ERR_TCK_UNKNOWN_9999'),
    malformedBody: buildMalformedPayload(wire),
    partialBody: buildPartialSuccessPayload(wire, okField, okCode),
    timeoutMs,
    canClamp: timeoutMs <= 3000,
    delayMs: timeoutMs + 400,
    awaitSec: Math.max(2, Math.ceil((timeoutMs + 1900) / 1000)),
    okAssertExpr: isTyped ? 'res.isOk' : 'res',
    okAssertMsg: isTyped ? 'primary success outcome must resolve to ExternOutcome.Ok' : 'primary success outcome must resolve to true',
    failClosedExpr: isTyped
      ? 'outcome.isFailure || outcome.toOption.exists(!_.isOk)'
      : 'outcome.isFailure || outcome.toOption.contains(false)',
  };
}

function emitHttpWireAssertions(lines, ep, pr, wire) {
  if (ep.method) {
    lines.push(`      assert(req.method.equalsIgnoreCase(${JSON.stringify(ep.method)}), s"expected HTTP ${ep.method}, got \${req.method}")`);
  }
  if (ep.serviceCode) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(ep.serviceCode)}), s"request wire body must contain serviceCode ${ep.serviceCode}")`);
  }
  if (pr.idempotencyKey) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(pr.idempotencyKey)}) || req.headers.keys.exists(_.equalsIgnoreCase(${JSON.stringify(pr.idempotencyKey)})), s"request must carry idempotencyKey ${pr.idempotencyKey}")`);
  }
  for (const envField of (wire.envelope ?? [])) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(envField)}) || req.headers.keys.exists(_.equalsIgnoreCase(${JSON.stringify(envField)})), s"request must contain wire.envelope field ${envField}")`);
  }
  for (const bf of (wire.bodyFields ?? []).slice(0, 5)) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(bf)}), s"request wire body must contain field ${bf}")`);
  }
}

function emitHttpIdempotentAndAdversarialTests(ec, implClass, args, cfg, lines) {
  for (const idem of cfg.idempotentOk) {
    const dupCodes = idem.when?.in ? idem.when.in : [idem.when?.eq ?? 'DUPLICATE'];
    for (const dupCode of dupCodes) {
      const dupBody = buildWirePayload(cfg.wire, idem.when?.field || cfg.okField, dupCode, cfg.isTyped);
      lines.push(`  test("[GL-27:${ec.name}] 2/5 idempotent-duplicate tolerance (${idem.when?.field || cfg.okField}==${dupCode})") {`);
      lines.push(`    withStubHttpServer(${JSON.stringify(cfg.urlKey)}, status = 200, contentType = ${JSON.stringify(cfg.ctype)}, body = ${JSON.stringify(dupBody)}) { _ =>`);
      lines.push(`      val connector = new ${implClass}()`);
      lines.push(`      val res = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
      lines.push(`      assert(${cfg.okAssertExpr}, "idempotent duplicate code ${dupCode} must be tolerated as ${cfg.isTyped ? 'ExternOutcome.Ok' : 'true'}")`);
      lines.push('    }', '  }', '');
    }
  }

  const adversarialCases = [
    ['3/5 adversarial unknown outcome must not fail-open', 200, cfg.ctype, cfg.unknownBody, 'unknown outcome'],
    ['4a/5 adversarial HTTP 500 must not fail-open', 500, 'text/plain', 'INTERNAL_ERROR', 'HTTP 500'],
    ['4b/5 adversarial malformed wire body must not fail-open', 200, cfg.ctype, cfg.malformedBody, 'malformed body'],
  ];
  if ((cfg.wire.format ?? 'json').toLowerCase() === 'json') {
    adversarialCases.push(['4c/5 adversarial partial-success batch must not fail-open', 200, cfg.ctype, cfg.partialBody, 'partial-success batch']);
  }
  for (const [title, status, ctype, body, desc] of adversarialCases) {
    lines.push(`  test("[GL-27:${ec.name}] ${title}") {`);
    lines.push(`    withStubHttpServer(${JSON.stringify(cfg.urlKey)}, status = ${status}, contentType = ${JSON.stringify(ctype)}, body = ${JSON.stringify(body)}) { _ =>`);
    lines.push(`      val connector = new ${implClass}()`);
    lines.push(`      val outcome = cancelOnClozeNotImplemented(Try(Await.result(connector.${ec.name}(${args}), 5.seconds)))`);
    lines.push(`      assert(${cfg.failClosedExpr}, s"${desc} must fail-closed, got: $outcome")`);
    lines.push('    }', '  }', '');
  }
}

function emitHttpPredicateTests(ec, implClass, lines, nominalSamples = new Map()) {
  const args = (ec.params ?? []).map(p => sampleScalaArg(p, nominalSamples)).join(', ');
  const cfg = resolveHttpOutcomeConfig(ec);

  lines.push(`  test("[GL-27:${ec.name}] 1/5 primary success (${cfg.okField}==${cfg.okCode}) & wire contract") {`);
  lines.push(`    withStubHttpServer(${JSON.stringify(cfg.urlKey)}, status = 200, contentType = ${JSON.stringify(cfg.ctype)}, body = ${JSON.stringify(cfg.okBody)}) { capture =>`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val res = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
  lines.push(`      assert(${cfg.okAssertExpr}, ${JSON.stringify(cfg.okAssertMsg)})`);
  lines.push('      val req = capture.lastRequest.getOrElse(fail("connector must issue a real HTTP request to stub server"))');
  emitHttpWireAssertions(lines, cfg.ep, cfg.pr, cfg.wire);
  lines.push('    }', '  }', '');

  emitHttpIdempotentAndAdversarialTests(ec, implClass, args, cfg, lines);

  if (cfg.canClamp) {
    lines.push(`  test("[GL-27:${ec.name}] 5/5 timeout clamp under delayed server (${cfg.delayMs}ms > ${cfg.timeoutMs}ms)") {`);
    lines.push(`    withStubHttpServer(${JSON.stringify(cfg.urlKey)}, status = 200, contentType = ${JSON.stringify(cfg.ctype)}, body = ${JSON.stringify(cfg.okBody)}, delayMs = ${cfg.delayMs}L) { _ =>`);
    lines.push(`      val connector = new ${implClass}()`);
    lines.push(`      val outcome = cancelOnClozeNotImplemented(Try(Await.result(connector.${ec.name}(${args}), ${cfg.awaitSec}.seconds)))`);
    lines.push(`      assert(${cfg.failClosedExpr}, s"delayed response exceeding timeout must fail-closed, got: $outcome")`);
    lines.push('    }', '  }', '');
  } else {
    lines.push(`  // [GL-27:${ec.name}] 5/5 timeout clamp deferred to S1 chaos TCK (declared timeout=${cfg.timeoutMs}ms > 3000ms unit-test budget)`, '');
  }
}

function emitSftpPredicateTests(ec, implClass, lines, nominalSamples = new Map()) {
  const pr = ec.protocol;
  const urlKey = pr.endpoint?.urlKey || 'ftp.host';
  const args = (ec.params ?? []).map(p => sampleScalaArg(p, nominalSamples)).join(', ');

  // 1. Embedded in-process Apache MINA sshd-sftp harness smoke (Fix B: honest smoke; semantic upload/exists assertions await sftp.op + remotePath)
  lines.push(`  test("[GL-27:${ec.name}] sftp embedded sshd-sftp harness smoke") {`);
  lines.push(`    withEmbeddedSftpServer(${JSON.stringify(urlKey)}) { rootDir =>`);
  lines.push('      assert(java.nio.file.Files.isDirectory(rootDir), "embedded SFTP virtual root must exist")');
  lines.push('      val publishedPort = sys.props.get("ftp.port").flatMap(p => Try(p.toInt).toOption).getOrElse(0)');
  lines.push('      assert(publishedPort > 0, s"embedded SFTP server must publish ephemeral port via sys.props(ftp.port), got: $publishedPort")');
  lines.push('    }');
  lines.push('  }');
  lines.push('');

  // 2. Unreachable SFTP endpoint must fail-closed
  lines.push(`  test("[GL-27:${ec.name}] sftp channel fail-closed when endpoint unreachable") {`);
  lines.push(`    withSysProps(Map(${JSON.stringify(urlKey)} -> "127.0.0.1", "ftp.port" -> "1")) {`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val outcome = cancelOnClozeNotImplemented(Try(Await.result(connector.${ec.name}(${args}), 5.seconds)))`);
  lines.push('      assert(outcome.isFailure || outcome.toOption.contains(false), s"unreachable SFTP endpoint must fail-closed, got: $outcome")');
  lines.push('    }');
  lines.push('  }');
  lines.push('');

  // 3. Semantic remote-file cases (sftp.op + remotePath): locks the truth path template against
  // the implementation by exercising the real remote layout inside the embedded sshd virtual root.
  const sftpSpec = pr.sftp;
  if (sftpSpec?.remotePath) {
    const concretePath = sftpSpec.remotePath.replace(/\{(\w+)\}/gu, (m, pName) => {
      const idx = (ec.params ?? []).findIndex(p => p.name === pName);
      return idx >= 0 ? sampleArgValue((ec.params ?? [])[idx]) : m;
    });
    const stillTemplated = concretePath.includes('{');
    if (!stillTemplated) {
      // positive: remote file present & non-empty under the virtual root -> predicate true
      lines.push(`  test("[GL-27:${ec.name}] sftp semantic (${sftpSpec.op}) remote file present -> true") {`);
      lines.push(`    withEmbeddedSftpServer(${JSON.stringify(urlKey)}) { rootDir =>`);
      lines.push(`      val target = rootDir.resolve(${JSON.stringify(concretePath)})`);
      lines.push('      java.nio.file.Files.createDirectories(target.getParent)');
      lines.push('      java.nio.file.Files.write(target, "gl27-tck".getBytes("UTF-8"))');
      lines.push(`      val connector = new ${implClass}()`);
      lines.push(`      val res = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
      lines.push(`      assert(res, s"remote file ${concretePath} present must yield true, got: $res")`);
      lines.push('    }');
      lines.push('  }');
      lines.push('');
      // negative: remote file absent -> fail-closed false
      lines.push(`  test("[GL-27:${ec.name}] sftp semantic (${sftpSpec.op}) remote file absent -> false") {`);
      lines.push(`    withEmbeddedSftpServer(${JSON.stringify(urlKey)}) { _ =>`);
      lines.push(`      val connector = new ${implClass}()`);
      lines.push(`      val res = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
      lines.push(`      assert(!res, s"remote file ${concretePath} absent must yield false, got: $res")`);
      lines.push('    }');
      lines.push('  }');
      lines.push('');
    }
  }
}

function resolveMqTestConfig(ec) {
  const pr = ec.protocol;
  const mq = pr.mq ?? { channel: ec.name, channelKind: 'topic', direction: 'produce', ordering: 'none', delivery: 'at-least-once', ack: 'manual-after-commit' };
  const wire = pr.wire ?? { format: 'json', envelope: [], bodyFields: [] };
  const outcomes = Array.isArray(pr.outcomeMapping) ? pr.outcomeMapping : [];
  const { okField, okCode } = resolvePrimaryOutcomeTarget(outcomes, { defaultField: 'ackStatus', defaultCode: 'ACKED' });
  return {
    pr,
    mq,
    wire,
    urlKey: pr.endpoint?.urlKey || 'mq.broker.url',
    ctype: contentTypeFor(wire),
    okBody: buildWirePayload(wire, okField, okCode),
    unknownBody: buildWirePayload(wire, okField, 'ERR_MQ_UNKNOWN_9999'),
    malformedBody: buildMalformedPayload(wire),
    dlqChannel: mq.dlq?.channel || `${mq.channel}.dlq`,
    maxRedeliveries: mq.dlq?.maxRedeliveries ?? 3,
  };
}

function emitMqWireAssertions(lines, pr, mq, wire) {
  if (pr.idempotencyKey) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(pr.idempotencyKey)}) || req.headers.keys.exists(_.equalsIgnoreCase(${JSON.stringify(pr.idempotencyKey)})), s"MQ message must carry idempotencyKey ${pr.idempotencyKey}")`);
  }
  if (mq.partitionKeyField) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(mq.partitionKeyField)}) || req.headers.keys.exists(_.equalsIgnoreCase(${JSON.stringify(mq.partitionKeyField)})), s"MQ message must carry partitionKeyField ${mq.partitionKeyField}")`);
  }
  for (const envField of (wire.envelope ?? [])) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(envField)}) || req.headers.keys.exists(_.equalsIgnoreCase(${JSON.stringify(envField)})), s"MQ message must carry wire.envelope field ${envField}")`);
  }
  for (const bf of (wire.bodyFields ?? []).slice(0, 5)) {
    lines.push(`      assert(req.body.contains(${JSON.stringify(bf)}), s"MQ payload must contain bodyField ${bf}")`);
  }
}

function emitMqPredicateTests(ec, implClass, lines, nominalSamples = new Map()) {
  const args = (ec.params ?? []).map(p => sampleScalaArg(p, nominalSamples)).join(', ');
  const { pr, mq, wire, urlKey, ctype, okBody, unknownBody, malformedBody, dlqChannel, maxRedeliveries } = resolveMqTestConfig(ec);

  lines.push(`  test("[GL-27-MQ:${ec.name}] 1/6 embedded InMemoryMessageBroker channel, ordering & DLQ contract") {`);
  lines.push(`    val broker = new InMemoryMessageBroker(maxRedeliveries = ${maxRedeliveries})`);
  lines.push(`    broker.publish(${JSON.stringify(mq.channel)}, key = "pk-1", idempotencyKey = "idem-1", body = "seq-1")`);
  lines.push(`    broker.publish(${JSON.stringify(mq.channel)}, key = "pk-1", idempotencyKey = "idem-2", body = "seq-2")`);
  lines.push(`    val m1 = broker.poll(${JSON.stringify(mq.channel)}).getOrElse(fail("expected first message"))`);
  lines.push(`    val m2 = broker.poll(${JSON.stringify(mq.channel)}).getOrElse(fail("expected second message"))`);
  lines.push('    assert(m1.body == "seq-1" && m2.body == "seq-2", "partition-key FIFO ordering must be preserved")');
  lines.push(`    broker.publish(${JSON.stringify(mq.channel)}, key = "pk-poison", idempotencyKey = "idem-poison", body = ${JSON.stringify(malformedBody)})`);
  lines.push(`    for (_ <- 1 to ${maxRedeliveries}) {`);
  lines.push(`      val pm = broker.poll(${JSON.stringify(mq.channel)}).getOrElse(fail("expected poison message for redelivery"))`);
  lines.push(`      broker.nack(pm, dlqChannel = ${JSON.stringify(dlqChannel)})`);
  lines.push('    }');
  lines.push(`    assert(broker.deadLetters(${JSON.stringify(dlqChannel)}).size == 1, s"poison message must route to DLQ ${dlqChannel} after ${maxRedeliveries} nacks")`);
  lines.push('  }', '');

  lines.push(`  test("[GL-27-MQ:${ec.name}] 2/6 happy-path MQ channel (${mq.channel}) & wire envelope contract") {`);
  lines.push(`    withEmbeddedMqBroker(${JSON.stringify(urlKey)}, ${JSON.stringify(mq.channel)}, ${JSON.stringify(dlqChannel)}, status = 200, contentType = ${JSON.stringify(ctype)}, responseBody = ${JSON.stringify(okBody)}) { broker =>`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val res = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
  lines.push('      assert(res, "MQ happy-path outcome must resolve to true")');
  lines.push('      val req = broker.lastCaptured.getOrElse(fail("MQ connector must publish/communicate with embedded broker"))');
  emitMqWireAssertions(lines, pr, mq, wire);
  lines.push('    }', '  }', '');

  lines.push(`  test("[GL-27-MQ:${ec.name}] 3/6 at-least-once redelivery idempotency") {`);
  lines.push(`    withEmbeddedMqBroker(${JSON.stringify(urlKey)}, ${JSON.stringify(mq.channel)}, ${JSON.stringify(dlqChannel)}, status = 200, contentType = ${JSON.stringify(ctype)}, responseBody = ${JSON.stringify(okBody)}) { _ =>`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val first = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
  lines.push(`      val second = cancelOnClozeNotImplemented(Await.result(connector.${ec.name}(${args}), 5.seconds))`);
  lines.push('      assert(first && second, "redelivered MQ invocation with identical idempotency key must succeed idempotently")');
  lines.push('    }', '  }', '');

  lines.push(`  test("[GL-27-MQ:${ec.name}] 4/6 adversarial poison/malformed payload must fail-closed") {`);
  lines.push(`    withEmbeddedMqBroker(${JSON.stringify(urlKey)}, ${JSON.stringify(mq.channel)}, ${JSON.stringify(dlqChannel)}, status = 200, contentType = ${JSON.stringify(ctype)}, responseBody = ${JSON.stringify(malformedBody)}) { _ =>`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val outcome = cancelOnClozeNotImplemented(Try(Await.result(connector.${ec.name}(${args}), 5.seconds)))`);
  lines.push('      assert(outcome.isFailure || outcome.toOption.contains(false), s"poison/malformed MQ response must fail-closed, got: $outcome")');
  lines.push('    }', '  }', '');

  lines.push(`  test("[GL-27-MQ:${ec.name}] 5/6 adversarial broker unreachable/disconnect must fail-closed") {`);
  lines.push(`    withSysProps(Map(${JSON.stringify(urlKey)} -> "http://127.0.0.1:1", "mq.channel" -> ${JSON.stringify(mq.channel)})) {`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val outcome = cancelOnClozeNotImplemented(Try(Await.result(connector.${ec.name}(${args}), 5.seconds)))`);
  lines.push('      assert(outcome.isFailure || outcome.toOption.contains(false), s"disconnected MQ broker must fail-closed, got: $outcome")');
  lines.push('    }', '  }', '');

  lines.push(`  test("[GL-27-MQ:${ec.name}] 6/6 adversarial unknown MQ ack/outcome code must not fail-open") {`);
  lines.push(`    withEmbeddedMqBroker(${JSON.stringify(urlKey)}, ${JSON.stringify(mq.channel)}, ${JSON.stringify(dlqChannel)}, status = 200, contentType = ${JSON.stringify(ctype)}, responseBody = ${JSON.stringify(unknownBody)}) { _ =>`);
  lines.push(`      val connector = new ${implClass}()`);
  lines.push(`      val outcome = cancelOnClozeNotImplemented(Try(Await.result(connector.${ec.name}(${args}), 5.seconds)))`);
  lines.push('      assert(outcome.isFailure || outcome.toOption.contains(false), s"unknown MQ ack/outcome code must fail-closed, got: $outcome")');
  lines.push('    }', '  }', '');
}

function sampleArgValue(param) {
  const kind = param?.resolvedType?.kind ?? 'string';
  if (kind === 'string') return `tck-${param?.name || 'arg'}-001`;
  if (kind === 'int') return '20261129';
  if (kind === 'bool') return 'true';
  return `tck-${param?.name || 'arg'}-001`;
}

function buildConnectorSuiteHeaderLines({ canonicalV2, packageName, suiteClass, hasHttp, hasSftp, hasMq }) {
  return [
    '// LOCKED EXECUTABLE CONNECTOR PROTOCOL & ADVERSARIAL TCK (GL-27 P3-b — DO NOT MODIFY)',
    `// canonicalSha256: ${canonicalV2.canonicalSha256}`,
    `package ${packageName}.infrastructure.connectors`,
    '',
    ...(hasHttp || hasMq ? ['import com.sun.net.httpserver.{HttpExchange, HttpHandler, HttpServer}'] : []),
    ...(hasSftp
      ? [
          'import java.nio.file.{Files, Path}',
          'import java.util.Collections',
          'import org.apache.sshd.common.file.virtualfs.VirtualFileSystemFactory',
          'import org.apache.sshd.server.SshServer',
          'import org.apache.sshd.server.auth.password.PasswordAuthenticator',
          'import org.apache.sshd.server.keyprovider.SimpleGeneratorHostKeyProvider',
          'import org.apache.sshd.sftp.server.SftpSubsystemFactory',
        ]
      : []),
    ...(hasHttp || hasMq ? ['import java.net.InetSocketAddress', 'import java.nio.charset.StandardCharsets', 'import java.util.concurrent.atomic.AtomicReference'] : []),
    ...(hasMq ? ['import java.util.concurrent.{ConcurrentHashMap, ConcurrentLinkedQueue}'] : []),
    'import org.scalatest.funsuite.AnyFunSuite',
    'import scala.concurrent.Await',
    'import scala.concurrent.duration._',
    'import scala.util.{Failure, Try}',
    '',
    `final class ${suiteClass} extends AnyFunSuite {`,
    '  private def isClozeNotImplemented(t: Throwable): Boolean = {',
    '    var cur = t',
    '    while (cur != null) {',
    '      if (cur.isInstanceOf[UnsupportedOperationException] && Option(cur.getMessage).exists(_.contains("CLOZE_NOT_IMPLEMENTED"))) return true',
    '      cur = cur.getCause',
    '    }',
    '    false',
    '  }',
    '',
    '  private def cancelOnClozeNotImplemented[T](thunk: => T): T =',
    '    try {',
    '      val v = thunk',
    '      v match {',
    '        case Failure(t) if isClozeNotImplemented(t) => cancel(s"expected-red cloze slot not yet implemented: ${t.getMessage}")',
    '        case _ => v',
    '      }',
    '    } catch {',
    '      case t: Throwable if isClozeNotImplemented(t) => cancel(s"expected-red cloze slot not yet implemented: ${t.getMessage}")',
    '    }',
    '',
    '  private def withSysProps[T](overrides: Map[String, String])(fn: => T): T = {',
    '    val prev: Map[String, Option[String]] = overrides.keys.map(k => k -> sys.props.get(k)).toMap',
    '    overrides.foreach { case (k, v) => sys.props.update(k, v) }',
    '    try fn',
    '    finally {',
    '      prev.foreach {',
    '        case (k, Some(v)) => sys.props.update(k, v)',
    '        case (k, None)    => sys.props.remove(k)',
    '      }',
    '    }',
    '  }',
    '',
  ];
}

function appendTransportHarnesses(lines, { hasHttp, hasSftp, hasMq }) {
  if (hasHttp) {
    lines.push(
      '  private final case class CapturedHttpRequest(method: String, path: String, headers: Map[String, String], body: String)',
      '  private final class RequestCapture {',
      '    private val ref = new AtomicReference[Option[CapturedHttpRequest]](None)',
      '    def record(r: CapturedHttpRequest): Unit = ref.set(Some(r))',
      '    def lastRequest: Option[CapturedHttpRequest] = ref.get()',
      '  }',
      '',
      '  private def withStubHttpServer(urlKey: String, status: Int, contentType: String, body: String, delayMs: Long = 0L)(fn: RequestCapture => Unit): Unit = {',
      '    val capture = new RequestCapture()',
      '    val server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0)',
      '    server.createContext("/", new HttpHandler {',
      '      override def handle(ex: HttpExchange): Unit = {',
      '        val reqBytes = ex.getRequestBody.readAllBytes()',
      '        val reqBody = new String(reqBytes, StandardCharsets.UTF_8)',
      '        val hdrBuilder = Map.newBuilder[String, String]',
      '        val it = ex.getRequestHeaders.entrySet().iterator()',
      '        while (it.hasNext) {',
      '          val entry = it.next()',
      '          val vals = new StringBuilder()',
      '          val vit = entry.getValue.iterator()',
      '          while (vit.hasNext) {',
      '            if (vals.nonEmpty) vals.append(",")',
      '            vals.append(vit.next())',
      '          }',
      '          hdrBuilder += (entry.getKey -> vals.toString())',
      '        }',
      '        capture.record(CapturedHttpRequest(ex.getRequestMethod, ex.getRequestURI.toString, hdrBuilder.result(), reqBody))',
      '        if (delayMs > 0L) Thread.sleep(delayMs)',
      '        val respBytes = body.getBytes(StandardCharsets.UTF_8)',
      '        ex.getResponseHeaders.set("Content-Type", contentType)',
      '        ex.sendResponseHeaders(status, respBytes.length.toLong)',
      '        val os = ex.getResponseBody',
      '        try os.write(respBytes) finally os.close()',
      '      }',
      '    })',
      '    server.start()',
      '    val baseUrl = s"http://127.0.0.1:${server.getAddress.getPort}"',
      '    try withSysProps(Map(urlKey -> baseUrl))(fn(capture))',
      '    finally server.stop(0)',
      '  }',
      '',
    );
  }
  if (hasSftp) {
    lines.push(
      '  private def withEmbeddedSftpServer(hostKey: String)(fn: Path => Unit): Unit = {',
      '    val rootDir = Files.createTempDirectory("gl27-sftp-tck-")',
      '    val keyFile = Files.createTempFile("gl27-sftp-hostkey-", ".ser")',
      '    val sshd = SshServer.setUpDefaultServer()',
      '    sshd.setHost("127.0.0.1")',
      '    sshd.setPort(0)',
      '    val keyProvider = new SimpleGeneratorHostKeyProvider(keyFile)',
      '    sshd.setKeyPairProvider(keyProvider)',
      '    sshd.setPasswordAuthenticator(new PasswordAuthenticator {',
      '      override def authenticate(username: String, password: String, session: org.apache.sshd.server.session.ServerSession): Boolean =',
      '        username == "tck-user" && password == "tck-pass"',
      '    })',
      '    sshd.setSubsystemFactories(Collections.singletonList(new SftpSubsystemFactory.Builder().build()))',
      '    sshd.setFileSystemFactory(new VirtualFileSystemFactory(rootDir))',
      '    sshd.start()',
      '    val hostKeyFingerprint = Option(keyProvider.loadKeys(null))',
      '      .flatMap { keys => val it = keys.iterator(); if (it.hasNext) Some(it.next()) else None }',
      '      .map(kp => org.apache.sshd.common.config.keys.KeyUtils.getFingerPrint(kp.getPublic))',
      '      .getOrElse("")',
      '    val props = Map(',
      '      hostKey -> "127.0.0.1",',
      '      "ftp.port" -> sshd.getPort.toString,',
      '      "ftp.user" -> "tck-user",',
      '      "ftp.password" -> "tck-pass",',
      '      "ftp.hostKeyFingerprint" -> hostKeyFingerprint',
      '    )',
      '    try withSysProps(props)(fn(rootDir))',
      '    finally {',
      '      Try(sshd.stop(true))',
      '      Try(Files.deleteIfExists(keyFile))',
      '    }',
      '  }',
      '',
    );
  }
  if (hasMq) {
    lines.push(
      '  private final class MqEnvelope(val channel: String, val key: String, val idempotencyKey: String, val body: String, val attempts: Int)',
      '  private final class CapturedMqWire(val method: String, val path: String, val headers: Map[String, String], val body: String)',
      '  private final class InMemoryMessageBroker(val maxRedeliveries: Int = 3) {',
      '    private val queues = new ConcurrentHashMap[String, ConcurrentLinkedQueue[MqEnvelope]]()',
      '    private val dlqs = new ConcurrentHashMap[String, ConcurrentLinkedQueue[MqEnvelope]]()',
      '    private val lastWire = new AtomicReference[Option[CapturedMqWire]](None)',
      '    private def queueOf(ch: String): ConcurrentLinkedQueue[MqEnvelope] =',
      '      queues.computeIfAbsent(ch, _ => new ConcurrentLinkedQueue[MqEnvelope]())',
      '    private def dlqOf(ch: String): ConcurrentLinkedQueue[MqEnvelope] =',
      '      dlqs.computeIfAbsent(ch, _ => new ConcurrentLinkedQueue[MqEnvelope]())',
      '    def publish(channel: String, key: String, idempotencyKey: String, body: String): Unit =',
      '      queueOf(channel).add(new MqEnvelope(channel, key, idempotencyKey, body, attempts = 1))',
      '    def poll(channel: String): Option[MqEnvelope] = Option(queueOf(channel).poll())',
      '    def nack(env: MqEnvelope, dlqChannel: String): Unit = {',
      '      if (env.attempts >= maxRedeliveries) dlqOf(dlqChannel).add(env)',
      '      else queueOf(env.channel).add(new MqEnvelope(env.channel, env.key, env.idempotencyKey, env.body, env.attempts + 1))',
      '    }',
      '    def deadLetters(dlqChannel: String): Vector[MqEnvelope] = {',
      '      val buf = Vector.newBuilder[MqEnvelope]',
      '      val it = dlqOf(dlqChannel).iterator()',
      '      while (it.hasNext) buf += it.next()',
      '      buf.result()',
      '    }',
      '    def recordWire(w: CapturedMqWire): Unit = lastWire.set(Some(w))',
      '    def lastCaptured: Option[CapturedMqWire] = lastWire.get()',
      '  }',
      '',
      '  private def withEmbeddedMqBroker(urlKey: String, channel: String, dlqChannel: String, status: Int, contentType: String, responseBody: String)(fn: InMemoryMessageBroker => Unit): Unit = {',
      '    val broker = new InMemoryMessageBroker()',
      '    val server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0)',
      '    server.createContext("/", new HttpHandler {',
      '      override def handle(ex: HttpExchange): Unit = {',
      '        val reqBody = new String(ex.getRequestBody.readAllBytes(), StandardCharsets.UTF_8)',
      '        val hdrBuilder = Map.newBuilder[String, String]',
      '        val it = ex.getRequestHeaders.entrySet().iterator()',
      '        while (it.hasNext) {',
      '          val entry = it.next()',
      '          val vals = new StringBuilder()',
      '          val vit = entry.getValue.iterator()',
      '          while (vit.hasNext) { if (vals.nonEmpty) vals.append(","); vals.append(vit.next()) }',
      '          hdrBuilder += (entry.getKey -> vals.toString())',
      '        }',
      '        broker.recordWire(new CapturedMqWire(ex.getRequestMethod, ex.getRequestURI.toString, hdrBuilder.result(), reqBody))',
      '        broker.publish(channel, key = "wire", idempotencyKey = "wire", body = reqBody)',
      '        val respBytes = responseBody.getBytes(StandardCharsets.UTF_8)',
      '        ex.getResponseHeaders.set("Content-Type", contentType)',
      '        ex.sendResponseHeaders(status, respBytes.length.toLong)',
      '        val os = ex.getResponseBody',
      '        try os.write(respBytes) finally os.close()',
      '      }',
      '    })',
      '    server.start()',
      '    val baseUrl = s"http://127.0.0.1:${server.getAddress.getPort}"',
      '    try withSysProps(Map(urlKey -> baseUrl, "mq.channel" -> channel, "mq.dlq.channel" -> dlqChannel))(fn(broker))',
      '    finally server.stop(0)',
      '  }',
      '',
    );
  }
}

export function emitExecutableScalaConnectorProtocolTckSpecs(canonicalV2, { packageName = 'example.v2' } = {}) {
  const externContracts = canonicalV2.structures?.externContracts ?? [];
  const pkgDir = packageName.replace(/\./gu, '/');
  const nominalSamples = buildNominalSamples(canonicalV2.structures);
  const byPort = new Map();
  for (const ec of externContracts) {
    if (!ec?.protocol && !(Array.isArray(ec?.examples) && ec.examples.length > 0)) continue;
    const portName = toPascal(ec.ownerPort || `${canonicalV2.context}ToolGate`);
    if (!byPort.has(portName)) byPort.set(portName, []);
    byPort.get(portName).push(ec);
  }

  const specs = [];
  for (const [portName, contracts] of byPort) {
    const implClass = `${portName}ConnectorImpl`;
    const suiteClass = `${portName}ConnectorProtocolTckSpec`;
    const flags = {
      hasHttp: contracts.some(c => c.protocol?.transport === 'http'),
      hasSftp: contracts.some(c => c.protocol?.transport === 'sftp'),
      hasMq: contracts.some(c => c.protocol?.transport === 'mq'),
    };
    const lines = buildConnectorSuiteHeaderLines({ canonicalV2, packageName, suiteClass, ...flags });
    appendTransportHarnesses(lines, flags);
    for (const ec of contracts) {
      const transport = ec.protocol?.transport;
      if (transport === 'http') emitHttpPredicateTests(ec, implClass, lines, nominalSamples);
      else if (transport === 'sftp') emitSftpPredicateTests(ec, implClass, lines, nominalSamples);
      else if (transport === 'mq') emitMqPredicateTests(ec, implClass, lines, nominalSamples);
      emitLocalExampleTests(ec, implClass, lines, nominalSamples);
    }
    lines.push('}', '');
    specs.push({
      portName,
      path: `scala/${pkgDir}/infrastructure/connectors/${suiteClass}.scala`,
      content: lines.join('\n'),
    });
  }
  return specs;
}
