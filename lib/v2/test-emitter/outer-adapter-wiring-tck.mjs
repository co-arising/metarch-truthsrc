// Issue #8: Standalone Outer-Adapter Wiring TCK Emitter (zero inner Akka / MongoDB / PostgreSQL).
// Exercises the REAL production Guice graph (HandwrittenBindingsModule + GeneratedBindingsModule):
//   *ExternPorts -> ConnectorBackedOutboundConnectors -> *ConnectorPort -> *ConnectorImpl -> local stub HTTP/SFTP
// Strips only inner eager bootstrap/scheduler bindings (*Bootstrap, *DeadlineScheduler) so outer adapters
// can be verified in isolation in < 1 second without starting Akka ClusterSharding or databases.
import { renderStrictExternParamSig } from '../targets/scala-play/scala-domain.mjs';

function toPascal(s) {
  return String(s || '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join('');
}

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

function sampleScalaArgForType(param, nominalSamples = new Map()) {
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
    default: return JSON.stringify(`wire-tck-${param?.name || 'arg'}-001`);
  }
}

function sampleArgValue(param) {
  const kind = param?.resolvedType?.kind ?? 'string';
  if (kind === 'string') return `wire-tck-${param?.name || 'arg'}-001`;
  if (kind === 'int') return '20261129';
  if (kind === 'bool') return 'true';
  return `wire-tck-${param?.name || 'arg'}-001`;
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

function contentTypeFor(wire) {
  const fmt = (wire?.format ?? 'json').toLowerCase();
  if (fmt === 'xml') return 'application/xml; charset=UTF-8';
  return 'application/json; charset=UTF-8';
}

function collectWiredExternCalls(canonicalV2, packageName) {
  const externContracts = canonicalV2.structures?.externContracts ?? [];
  if (externContracts.length === 0) return [];
  const contractByName = new Map(externContracts.map(c => [c.name, c]));
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const wiredCalls = [];
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    for (const ext of beh.externs ?? []) {
      const contract = contractByName.get(ext.name);
      const transport = contract?.protocol?.transport;
      if (transport !== 'http' && transport !== 'sftp') continue;
      wiredCalls.push({
        storyTarget: beh.target,
        storyPascal: pascal,
        externPortsType: `${pascal}ExternPorts`,
        ext,
        contract,
        sigInfo: renderStrictExternParamSig(ext, canonicalV2, packageName),
      });
    }
  }
  return wiredCalls;
}

function resolveOuterHttpOkTarget(pr) {
  const isOkOutcome = o => (o.result === 'true' || o.result === 'ok');
  const outcomes = Array.isArray(pr.outcomeMapping) ? pr.outcomeMapping : [];
  const primaryOk = outcomes.find(o => isOkOutcome(o) && !o.when?.default && o.semantics !== 'idempotent-duplicate')
    || outcomes.find(o => isOkOutcome(o) && !o.when?.default);
  return {
    okField: primaryOk?.when?.field || 'returnCode',
    okCode: primaryOk?.when?.eq ?? primaryOk?.when?.in?.[0] ?? '000000',
  };
}

function emitOuterWiringHttpTests(lines, w, argExprs) {
  const ec = w.contract;
  const pr = ec.protocol;
  const wire = pr.wire ?? { format: 'json', envelope: [], bodyFields: [] };
  const urlKey = pr.endpoint?.urlKey || 'extern.server.url';
  const isTyped = Boolean(ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
  const { okField, okCode } = resolveOuterHttpOkTarget(pr);
  const ctype = contentTypeFor(wire);
  const okBody = buildWirePayload(wire, okField, okCode, isTyped);
  const okAssert = isTyped ? 'ok.isOk' : 'ok';
  const failAssert = isTyped ? '!ok.isOk' : '!ok';

  lines.push(`  test("[OUTER-WIRING:${w.externPortsType}.${ec.name}] HTTP happy-path roundtrip via Guice-wired ConnectorBackedOutboundConnectors") {`);
  lines.push('    val injector = buildOuterAdapterInjector()');
  lines.push(`    val externs = injector.getInstance(classOf[${w.externPortsType}])`);
  lines.push(`    withStubHttpServer(${JSON.stringify(urlKey)}, status = 200, contentType = ${JSON.stringify(ctype)}, body = ${JSON.stringify(okBody)}) { capture =>`);
  lines.push(`      val ok = externs.${ec.name}(${argExprs})`);
  lines.push(`      assert(${okAssert}, "${w.externPortsType}.${ec.name} must succeed through Guice-wired HTTP connector")`);
  lines.push('      assert(capture.lastRequest.isDefined, "Guice-wired ExternPorts must actually hit the local HTTP stub server")');
  lines.push('    }', '  }', '');

  const failLabel = isTyped ? 'non-Ok' : 'false';
  lines.push(`  test("[OUTER-WIRING:${w.externPortsType}.${ec.name}] HTTP 500 fails closed (${failLabel}) without uncaught exception") {`);
  lines.push('    val injector = buildOuterAdapterInjector()');
  lines.push(`    val externs = injector.getInstance(classOf[${w.externPortsType}])`);
  lines.push(`    withStubHttpServer(${JSON.stringify(urlKey)}, status = 500, contentType = "text/plain", body = "INTERNAL_ERROR") { _ =>`);
  lines.push(`      val ok = externs.${ec.name}(${argExprs})`);
  lines.push(`      assert(${failAssert}, "${w.externPortsType}.${ec.name} must fail-closed on HTTP 500")`);
  lines.push('    }', '  }', '');
}

function emitOuterWiringSftpTests(lines, w, argExprs) {
  const ec = w.contract;
  const pr = ec.protocol;
  const urlKey = pr.endpoint?.urlKey || 'ftp.host';
  const sftpSpec = pr.sftp;
  const concretePath = sftpSpec?.remotePath
    ? sftpSpec.remotePath.replace(/\{(\w+)\}/gu, (m, pName) => {
        const tp = w.sigInfo.typedParams.find(x => x.name === pName && x.matched);
        return tp?.resolvedType ? sampleArgValue({ name: tp.name, resolvedType: tp.resolvedType }) : m;
      })
    : null;
  if (concretePath && !concretePath.includes('{')) {
    lines.push(`  test("[OUTER-WIRING:${w.externPortsType}.${ec.name}] SFTP roundtrip via Guice-wired ConnectorBackedOutboundConnectors") {`);
    lines.push('    val injector = buildOuterAdapterInjector()');
    lines.push(`    val externs = injector.getInstance(classOf[${w.externPortsType}])`);
    lines.push(`    withEmbeddedSftpServer(${JSON.stringify(urlKey)}) { rootDir =>`);
    lines.push(`      val target = rootDir.resolve(${JSON.stringify(concretePath)})`);
    lines.push('      Files.createDirectories(target.getParent)');
    lines.push('      Files.write(target, "outer-wiring-tck".getBytes("UTF-8"))');
    lines.push(`      val ok = externs.${ec.name}(${argExprs})`);
    lines.push(`      assert(ok, "${w.externPortsType}.${ec.name} must return true when remote SFTP file exists")`);
    lines.push('    }', '  }', '');
  }
  lines.push(`  test("[OUTER-WIRING:${w.externPortsType}.${ec.name}] SFTP unreachable fails closed (false) via Guice-wired ExternPorts") {`);
  lines.push('    val injector = buildOuterAdapterInjector()');
  lines.push(`    val externs = injector.getInstance(classOf[${w.externPortsType}])`);
  lines.push(`    withSysProps(Map(${JSON.stringify(urlKey)} -> "127.0.0.1", "ftp.port" -> "1")) {`);
  lines.push(`      val ok = externs.${ec.name}(${argExprs})`);
  lines.push(`      assert(!ok, "${w.externPortsType}.${ec.name} must fail-closed (false) when SFTP endpoint is unreachable")`);
  lines.push('    }', '  }', '');
}

function collectNominalImports(wiredCalls, nominalSamples) {
  const imports = new Set();
  for (const w of wiredCalls) {
    for (const tp of w.sigInfo.typedParams) {
      const tn = tp.resolvedType?.typeName;
      if (tn && nominalSamples.has(tn)) imports.add(tn);
    }
  }
  return [...imports].sort();
}

export function emitExecutableScalaOuterAdapterWiringTckSpec(canonicalV2, { packageName = 'example.v2' } = {}) {
  const wiredCalls = collectWiredExternCalls(canonicalV2, packageName);
  if (wiredCalls.length === 0) return null;

  const pkgDir = packageName.replace(/\./gu, '/');
  const aggsWithCmds = (canonicalV2.structures?.aggregates ?? []).filter(a => (a.commands ?? []).length > 0);
  const nominalSamples = buildNominalSamples(canonicalV2.structures);
  const hasHttp = wiredCalls.some(w => w.contract.protocol.transport === 'http');
  const hasSftp = wiredCalls.some(w => w.contract.protocol.transport === 'sftp');
  const distinctStories = [...new Map(wiredCalls.map(w => [w.storyPascal, w])).values()];
  const nominalImports = collectNominalImports(wiredCalls, nominalSamples);

  const lines = [
    '// LOCKED EXECUTABLE OUTER-ADAPTER WIRING TCK (Issue #8 — DO NOT MODIFY)',
    '// Verifies real Guice DI activation (HandwrittenBindingsModule -> ConnectorBackedOutboundConnectors -> *ConnectorImpl)',
    '// and end-to-end *ExternPorts -> wire transport roundtrips with zero Akka / MongoDB / PostgreSQL.',
    `// canonicalSha256: ${canonicalV2.canonicalSha256}`,
    `package ${packageName}.infrastructure.connectors`,
    '',
    'import com.google.inject.{AbstractModule, Binding, Guice, Injector, Module, Stage}',
    'import com.google.inject.spi.{DefaultElementVisitor, Element, Elements}',
    'import com.google.inject.util.Modules',
    ...(hasHttp ? ['import com.sun.net.httpserver.{HttpExchange, HttpHandler, HttpServer}'] : []),
    ...(hasHttp ? ['import java.net.InetSocketAddress', 'import java.nio.charset.StandardCharsets', 'import java.util.concurrent.atomic.AtomicReference'] : []),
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
    'import org.scalatest.funsuite.AnyFunSuite',
    'import scala.concurrent.ExecutionContext',
    'import scala.util.Try',
    `import ${packageName}.application.connectors.OutboundConnectorsPort`,
    ...distinctStories.map(s => `import ${packageName}.application.services.${s.externPortsType}`),
    ...nominalImports.map(tn => `import ${packageName}.domain.values.${tn}`),
    `import ${packageName}.modules.HandwrittenBindingsModule`,
    '',
    'final class OuterAdapterWiringTckSpec extends AnyFunSuite {',
    '  private def buildOuterAdapterInjector(): Injector = {',
    '    val rawElements = Elements.getElements(new HandwrittenBindingsModule())',
    '    val filtered = new java.util.ArrayList[Element]()',
    '    val it = rawElements.iterator()',
    '    while (it.hasNext) {',
    '      val el = it.next()',
    '      val keep = el.acceptVisitor(new DefaultElementVisitor[Boolean] {',
    '        override protected def visitOther(element: Element): Boolean = true',
    '        override def visit[T](binding: Binding[T]): Boolean = {',
    '          val rawName = binding.getKey.getTypeLiteral.getRawType.getSimpleName',
    '          !rawName.endsWith("Bootstrap") && !rawName.endsWith("DeadlineScheduler") && rawName != "ServerSnapshotProvider"',
    '        }',
    '      })',
    '      if (keep) filtered.add(el)',
    '    }',
    '    val outerBaseModule: Module = Elements.getModule(filtered)',
    '    val testOverrides = new AbstractModule {',
    '      override def configure(): Unit = {',
    '        bind(classOf[ExecutionContext]).toInstance(ExecutionContext.global)',
    ...(aggsWithCmds.length > 0
      ? [
          '        bind(classOf[AggregateCommandDispatcher]).toInstance(',
          `          new AggregateCommandDispatcher(${aggsWithCmds.map(() => 'null').join(', ')})(ExecutionContext.global)`,
          '        )',
        ]
      : []),
    '      }',
    '    }',
    '    Guice.createInjector(Stage.DEVELOPMENT, Modules.`override`(outerBaseModule).`with`(testOverrides))',
    '  }',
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

  if (hasHttp) {
    lines.push(
      '  private final class CapturedHttpRequest(val method: String, val path: String, val body: String)',
      '  private final class RequestCapture {',
      '    private val ref = new AtomicReference[Option[CapturedHttpRequest]](None)',
      '    def record(r: CapturedHttpRequest): Unit = ref.set(Some(r))',
      '    def lastRequest: Option[CapturedHttpRequest] = ref.get()',
      '  }',
      '',
      '  private def withStubHttpServer(urlKey: String, status: Int, contentType: String, body: String)(fn: RequestCapture => Unit): Unit = {',
      '    val capture = new RequestCapture()',
      '    val server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0)',
      '    server.createContext("/", new HttpHandler {',
      '      override def handle(ex: HttpExchange): Unit = {',
      '        val reqBody = new String(ex.getRequestBody.readAllBytes(), StandardCharsets.UTF_8)',
      '        capture.record(new CapturedHttpRequest(ex.getRequestMethod, ex.getRequestURI.toString, reqBody))',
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
      '    val rootDir = Files.createTempDirectory("outer-wiring-sftp-tck-")',
      '    val keyFile = Files.createTempFile("outer-wiring-sftp-hostkey-", ".ser")',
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

  lines.push('  test("[OUTER-WIRING] Guice HandwrittenBindingsModule activates ConnectorBackedOutboundConnectors and all *ExternPorts without Akka/DB") {');
  lines.push('    val injector = buildOuterAdapterInjector()');
  lines.push('    val outbound = injector.getInstance(classOf[OutboundConnectorsPort])');
  lines.push('    assert(outbound.isInstanceOf[ConnectorBackedOutboundConnectors], s"expected ConnectorBackedOutboundConnectors, got ${outbound.getClass.getName} (check HandwrittenBindingsModule)")');
  for (const s of distinctStories) {
    lines.push(`    assert(injector.getInstance(classOf[${s.externPortsType}]) != null, "${s.externPortsType} must resolve via Guice")`);
  }
  lines.push('  }', '');

  for (const w of wiredCalls) {
    const argExprs = w.sigInfo.typedParams.map(tp => (
      tp.matched && tp.resolvedType
        ? sampleScalaArgForType({ name: tp.name, resolvedType: tp.resolvedType }, nominalSamples)
        : JSON.stringify(`wire-tck-${tp.name}-001`)
    )).join(', ');
    if (w.contract.protocol.transport === 'http') {
      emitOuterWiringHttpTests(lines, w, argExprs);
    } else if (w.contract.protocol.transport === 'sftp') {
      emitOuterWiringSftpTests(lines, w, argExprs);
    }
  }

  lines.push('}', '');
  return {
    path: `scala/${pkgDir}/infrastructure/connectors/OuterAdapterWiringTckSpec.scala`,
    content: lines.join('\n'),
    wiredCount: wiredCalls.length,
    storyCount: distinctStories.length,
  };
}
