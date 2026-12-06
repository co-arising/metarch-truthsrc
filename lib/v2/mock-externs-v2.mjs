// Issue #8: Standalone Mock Externs Service & Independent Counterparty Fixture Drift Validator.
// Runs independently with zero external dependencies (Node built-in node:http).
// Keeps counterparty fixtures outside truth/ (e.g. governance/counterparty-fixtures/) so the mock oracle
// is independently authored from counterparty specs and cross-checked against canonical-v2.json for drift.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, relative, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';

function collectFixtureFiles(dirOrFile, out = []) {
  if (!dirOrFile || !existsSync(dirOrFile)) return out;
  const st = statSync(dirOrFile);
  if (st.isFile()) {
    if (/\.(?:ya?ml|json)$/u.test(dirOrFile)) out.push(dirOrFile);
    return out;
  }
  for (const entry of readdirSync(dirOrFile, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dirOrFile, entry.name);
    if (entry.isDirectory()) collectFixtureFiles(full, out);
    else if (entry.isFile() && /\.(?:ya?ml|json)$/u.test(entry.name)) out.push(full);
  }
  return out;
}

export function loadCounterpartyFixtures(fixturesPath) {
  const files = collectFixtureFiles(fixturesPath ? resolve(fixturesPath) : null);
  const docs = [];
  const endpoints = [];
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const parsed = file.endsWith('.json') ? JSON.parse(raw) : parseStructuredDoc(raw);
    const rel = fixturesPath ? relative(resolve(fixturesPath), file) || file : file;
    docs.push({
      file: rel,
      counterparty: parsed?.counterparty ?? 'unknown',
      sourceDocRef: parsed?.sourceDocRef ?? null,
      endpointCount: Array.isArray(parsed?.endpoints) ? parsed.endpoints.length : 0,
    });
    for (const ep of parsed?.endpoints ?? []) {
      endpoints.push({
        ...ep,
        _fixtureFile: rel,
        _counterparty: parsed?.counterparty ?? 'unknown',
        _sourceDocRef: parsed?.sourceDocRef ?? null,
      });
    }
  }
  return { files: docs, endpoints };
}

function outcomeAcceptsCode(outcomeMapping, field, codeValue) {
  const outcomes = Array.isArray(outcomeMapping) ? outcomeMapping : [];
  const valStr = String(codeValue ?? '');
  for (const o of outcomes) {
    if (o.result !== 'true' && o.result !== 'ok') continue;
    const w = o.when ?? {};
    if (w.default) continue;
    if (w.field && field && String(w.field) !== String(field)) continue;
    if (w.eq !== undefined && String(w.eq) === valStr) return true;
    if (Array.isArray(w.in) && w.in.map(String).includes(valStr)) return true;
  }
  return false;
}

function pushFieldDrift(drifts, { code, extern, file, expected, actual, label }) {
  if (!expected || !actual || expected === actual) return;
  drifts.push({
    code,
    extern,
    file,
    expected,
    actual,
    message: `${label} drift on "${extern}": canonical=${expected}, fixture=${actual}`,
  });
}

function checkEndpointTransportDrift(ep, name, pr, drifts) {
  const fxTransport = String(ep.transport ?? pr.transport ?? '').toLowerCase();
  pushFieldDrift(drifts, {
    code: 'MOCK_FIXTURE_TRANSPORT_DRIFT', extern: name, file: ep._fixtureFile,
    expected: pr.transport, actual: fxTransport, label: 'transport',
  });
  if (pr.transport === 'http' || pr.transport === 'sftp') {
    pushFieldDrift(drifts, {
      code: 'MOCK_FIXTURE_URLKEY_DRIFT', extern: name, file: ep._fixtureFile,
      expected: pr.endpoint?.urlKey ?? null, actual: ep.urlKey, label: 'urlKey',
    });
    pushFieldDrift(drifts, {
      code: 'MOCK_FIXTURE_SERVICECODE_DRIFT', extern: name, file: ep._fixtureFile,
      expected: pr.endpoint?.serviceCode ?? null, actual: ep.match?.serviceCode ?? null, label: 'serviceCode',
    });
  } else if (pr.transport === 'mq') {
    pushFieldDrift(drifts, {
      code: 'MOCK_FIXTURE_MQ_CHANNEL_DRIFT', extern: name, file: ep._fixtureFile,
      expected: pr.mq?.channel ?? null, actual: ep.channel, label: 'MQ channel',
    });
  }
}

function checkResponseRequiredFields(ep, name, pr, resp, drifts) {
  const responseFields = pr.wire?.responseFields;
  if (!responseFields || responseFields.length === 0 || resp.body === undefined) return;
  const bodyText = typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body);
  const respName = resp.name ?? 'unnamed';
  for (const rf of responseFields) {
    if (!bodyText.includes(rf)) {
      drifts.push({
        code: 'MOCK_FIXTURE_RESPONSE_FIELD_MISSING',
        extern: name,
        file: ep._fixtureFile,
        response: respName,
        field: rf,
        message: `fixture success response "${respName}" for "${name}" does not contain declared wire.responseField "${rf}"`,
      });
    }
  }
}

function checkEndpointResponseDrift(ep, name, pr, resp, drifts) {
  if (resp.codeValue === undefined || resp.outcome === undefined) return;
  const acceptedByCanon = outcomeAcceptsCode(pr.outcomeMapping, resp.codeField, resp.codeValue);
  const normOutcome = String(resp.outcome).trim().toLowerCase();
  const fixtureExpectsOk = resp.outcome === true || normOutcome === 'true' || normOutcome === 'ok';
  const respName = resp.name ?? 'unnamed';
  const fieldLabel = resp.codeField ?? 'code';
  if (fixtureExpectsOk && !acceptedByCanon) {
    drifts.push({
      code: 'MOCK_FIXTURE_SUCCESS_CODE_UNMAPPED',
      extern: name,
      file: ep._fixtureFile,
      response: respName,
      codeField: resp.codeField ?? null,
      codeValue: String(resp.codeValue),
      message: `fixture response "${respName}" expects outcome=${normOutcome} for ${fieldLabel}=${resp.codeValue}, but canonical outcomeMapping does not map it to true/ok`,
    });
  } else if (!fixtureExpectsOk && acceptedByCanon) {
    drifts.push({
      code: 'MOCK_FIXTURE_FAILURE_CODE_MAPPED_TRUE',
      extern: name,
      file: ep._fixtureFile,
      response: respName,
      codeField: resp.codeField ?? null,
      codeValue: String(resp.codeValue),
      message: `fixture response "${respName}" expects outcome=${normOutcome} for ${fieldLabel}=${resp.codeValue}, but canonical outcomeMapping maps it to true/ok`,
    });
  }
  if (fixtureExpectsOk) checkResponseRequiredFields(ep, name, pr, resp, drifts);
}

function validateFixtureEndpoint(ep, byName, coveredNames, drifts, matched) {
  const name = String(ep.extern ?? '').trim();
  if (!name) {
    drifts.push({
      code: 'MOCK_FIXTURE_MISSING_EXTERN',
      file: ep._fixtureFile,
      message: 'counterparty fixture endpoint is missing required "extern" field',
    });
    return;
  }
  const contract = byName.get(name);
  if (!contract) {
    drifts.push({
      code: 'MOCK_FIXTURE_UNKNOWN_EXTERN',
      extern: name,
      file: ep._fixtureFile,
      message: `fixture references extern "${name}" which does not exist in canonical-v2 externContracts`,
    });
    return;
  }
  coveredNames.add(name);
  const pr = contract.protocol;
  if (!pr) {
    drifts.push({
      code: 'MOCK_FIXTURE_CONTRACT_WITHOUT_PROTOCOL',
      extern: name,
      file: ep._fixtureFile,
      message: `canonical externContract "${name}" has no protocol block to validate against fixture`,
    });
    return;
  }
  checkEndpointTransportDrift(ep, name, pr, drifts);
  for (const resp of ep.responses ?? []) checkEndpointResponseDrift(ep, name, pr, resp, drifts);
  matched.push({
    extern: name,
    transport: pr.transport,
    urlKey: pr.endpoint?.urlKey ?? pr.mq?.channel ?? null,
    responses: (ep.responses ?? []).length,
    counterparty: ep._counterparty,
    sourceDocRef: ep._sourceDocRef,
  });
}

export function validateCounterpartyFixtureDrift(canonicalV2, loadedFixtures) {
  const contracts = canonicalV2?.structures?.externContracts ?? [];
  const byName = new Map(contracts.map(c => [c.name, c]));
  const drifts = [];
  const matched = [];
  const coveredNames = new Set();

  for (const ep of loadedFixtures?.endpoints ?? []) {
    validateFixtureEndpoint(ep, byName, coveredNames, drifts, matched);
  }

  const uncoveredContracts = contracts
    .filter(c => Boolean(c.protocol) && !coveredNames.has(c.name))
    .map(c => ({
      extern: c.name,
      transport: c.protocol.transport,
      urlKey: c.protocol.endpoint?.urlKey ?? c.protocol.mq?.channel ?? null,
    }));

  return {
    schemaVersion: 'co-arising.mock-externs-drift/v1',
    passed: drifts.length === 0,
    driftCount: drifts.length,
    matchedCount: matched.length,
    uncoveredCount: uncoveredContracts.length,
    matched,
    uncoveredContracts,
    drifts,
  };
}

function pickPrimaryOkOutcome(outcomes) {
  const isOk = o => (o.result === 'true' || o.result === 'ok');
  return outcomes.find(o => isOk(o) && !o.when?.default && o.semantics !== 'idempotent-duplicate')
    || outcomes.find(o => isOk(o) && !o.when?.default);
}

function buildFallbackResponseBody({ isXml, okField, okCode, respFields }) {
  if (isXml) {
    const extraXml = respFields.map(rf => `<${rf}>sample-${rf}</${rf}>`).join('');
    return `<Response><Head><${okField}>${okCode}</${okField}></Head><Body><status>${okCode}</status>${extraXml}</Body></Response>`;
  }
  const encodedCode = JSON.stringify(okCode);
  if (respFields.length === 0) {
    return `{"cd":{"${okField}":${encodedCode},"results":[{"${okField}":${encodedCode}}]}}`;
  }
  const extraJson = respFields.map(rf => `,${JSON.stringify(rf)}:${JSON.stringify(`sample-${rf}`)}`).join('');
  return `{"cd":{"${okField}":${encodedCode},"results":[{"${okField}":${encodedCode}${extraJson}}]${extraJson}},"${okField}":${encodedCode}${extraJson}}`;
}

function resolveFallbackWireSpec(pr) {
  const wire = pr.wire ?? { format: 'json' };
  const outcomes = Array.isArray(pr.outcomeMapping) ? pr.outcomeMapping : [];
  const primaryOk = pickPrimaryOkOutcome(outcomes);
  const when = primaryOk?.when ?? {};
  const okField = when.field || 'returnCode';
  const okCode = when.eq ?? when.in?.[0] ?? '000000';
  const isXml = (wire.format ?? 'json').toLowerCase() === 'xml';
  const respFields = Array.isArray(wire.responseFields) ? wire.responseFields : [];
  return { isXml, okField, okCode, respFields };
}

function synthesizeFallbackEndpoint(ec) {
  const pr = ec.protocol;
  if (!pr || (pr.transport !== 'http' && pr.transport !== 'mq')) return null;
  const spec = resolveFallbackWireSpec(pr);
  const endpoint = pr.endpoint ?? {};
  return {
    extern: ec.name,
    transport: pr.transport,
    urlKey: endpoint.urlKey ?? pr.mq?.channel ?? 'extern.server.url',
    method: endpoint.method ?? 'POST',
    contentType: spec.isXml ? 'application/xml; charset=UTF-8' : 'application/json; charset=UTF-8',
    match: endpoint.serviceCode ? { serviceCode: endpoint.serviceCode } : {},
    responses: [
      {
        name: 'primary-success',
        status: 200,
        outcome: true,
        codeField: spec.okField,
        codeValue: spec.okCode,
        body: buildFallbackResponseBody(spec),
      },
    ],
    _counterparty: 'canonical-fallback',
  };
}

export function synthesizeFallbackEndpoints(canonicalV2) {
  const endpoints = [];
  for (const ec of canonicalV2?.structures?.externContracts ?? []) {
    const ep = synthesizeFallbackEndpoint(ec);
    if (ep) endpoints.push(ep);
  }
  return endpoints;
}

function matchEndpoint(endpoints, { urlPath, method, body }) {
  const cleanPath = String(urlPath || '/').split('?')[0];
  const segments = cleanPath.split('/').filter(Boolean);
  const pathKeyHint = segments[0] ? decodeURIComponent(segments[0]) : null;

  const candidates = endpoints.filter(ep => {
    if (ep.transport && ep.transport !== 'http' && ep.transport !== 'mq') return false;
    if (ep.method && method && ep.method.toUpperCase() !== method.toUpperCase()) return false;
    if (pathKeyHint && ep.urlKey && pathKeyHint === ep.urlKey) return true;
    if (!pathKeyHint) return true;
    return ep.match?.path ? cleanPath.endsWith(ep.match.path) : true;
  });

  const scored = candidates.map(ep => {
    let score = 0;
    if (pathKeyHint && ep.urlKey === pathKeyHint) score += 10;
    if (ep.match?.serviceCode) {
      if (!body.includes(ep.match.serviceCode)) return { ep, score: -1 };
      score += 50;
    }
    if (Array.isArray(ep.match?.bodyContains) && ep.match.bodyContains.length > 0) {
      for (const needle of ep.match.bodyContains) {
        if (!body.includes(String(needle))) return { ep, score: -1 };
        score += 10;
      }
    }
    if (ep.match?.path && cleanPath.includes(ep.match.path)) score += 20;
    return { ep, score };
  }).filter(x => x.score >= 0);

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.ep ?? null;
}

function extractScenarioName(req, parsedUrl) {
  const scenarioHeader = req.headers['x-truthsrc-mock-scenario'];
  return String(
    (Array.isArray(scenarioHeader) ? scenarioHeader[0] : scenarioHeader)
    ?? parsedUrl.searchParams.get('scenario')
    ?? ''
  ).trim();
}

function trySendFaultResponse(res, reqFault, matchedEp) {
  if (reqFault === 'http-500') {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=UTF-8' });
    res.end('TRUTHSRC_MOCK_INJECTED_HTTP_500');
    return true;
  }
  if (reqFault === 'malformed') {
    res.writeHead(200, { 'Content-Type': matchedEp?.contentType ?? 'application/json; charset=UTF-8' });
    res.end('{"broken":');
    return true;
  }
  if (reqFault === 'unknown-code') {
    const isXml = String(matchedEp?.contentType ?? '').includes('xml');
    res.writeHead(200, { 'Content-Type': matchedEp?.contentType ?? 'application/json; charset=UTF-8' });
    res.end(isXml
      ? '<Response><Head><returnCode>MOCK_UNKNOWN_999</returnCode></Head></Response>'
      : '{"cd":{"returnCode":"MOCK_UNKNOWN_999","results":[{"success":"MOCK_UNKNOWN_999"}]}}');
    return true;
  }
  return false;
}

function selectMockResponse(matchedEp, scenarioName) {
  const responses = Array.isArray(matchedEp.responses) ? matchedEp.responses : [];
  return (scenarioName ? responses.find(r => r.name === scenarioName) : null)
    ?? responses.find(r => r.outcome === true || r.outcome === 'true')
    ?? responses[0];
}

function sendMatchedMockResponse(res, matchedEp, chosen) {
  const status = Number(chosen.status ?? 200);
  const contentType = chosen.contentType ?? matchedEp.contentType ?? 'application/json; charset=UTF-8';
  const respBody = typeof chosen.body === 'string' ? chosen.body : JSON.stringify(chosen.body ?? {});
  const delayMs = Number(chosen.delayMs ?? 0);
  const send = () => {
    res.writeHead(status, {
      'Content-Type': contentType,
      'X-Truthsrc-Mock-Extern': matchedEp.extern,
      'X-Truthsrc-Mock-Scenario': chosen.name ?? 'default',
    });
    res.end(respBody);
  };
  if (delayMs > 0) setTimeout(send, delayMs);
  else send();
}

export async function startMockExternsServer({
  canonicalV2 = null,
  fixturesPath = null,
  host = '127.0.0.1',
  port = 0,
  faultMode = 'none',
} = {}) {
  const loaded = fixturesPath ? loadCounterpartyFixtures(fixturesPath) : { files: [], endpoints: [] };
  const usingCounterpartyFixtures = loaded.endpoints.length > 0;
  const endpoints = usingCounterpartyFixtures
    ? loaded.endpoints
    : synthesizeFallbackEndpoints(canonicalV2);
  const driftReport = canonicalV2 && usingCounterpartyFixtures
    ? validateCounterpartyFixtureDrift(canonicalV2, loaded)
    : null;

  const capturedRequests = [];
  const server = createServer((req, res) => {
    const reqUrl = req.url || '/';
    const parsedUrl = new URL(reqUrl, `http://${host}`);

    if (req.method === 'GET' && parsedUrl.pathname === '/__truthsrc/health') {
      const payload = JSON.stringify({
        ok: true,
        mode: usingCounterpartyFixtures ? 'counterparty-fixtures' : 'canonical-fallback',
        endpointCount: endpoints.length,
        faultMode,
        driftPassed: driftReport ? driftReport.passed : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      res.end(payload);
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/__truthsrc/requests') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      res.end(JSON.stringify({ count: capturedRequests.length, requests: capturedRequests }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/__truthsrc/reset') {
      capturedRequests.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      res.end(JSON.stringify({ reset: true }));
      return;
    }

    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const scenarioName = extractScenarioName(req, parsedUrl);
      const reqFault = String(parsedUrl.searchParams.get('fault') ?? faultMode ?? 'none').trim().toLowerCase();

      const matchedEp = matchEndpoint(endpoints, {
        urlPath: parsedUrl.pathname,
        method: req.method,
        body,
      });

      capturedRequests.push({
        ts: new Date().toISOString(),
        method: req.method,
        path: parsedUrl.pathname,
        matchedExtern: matchedEp?.extern ?? null,
        scenario: scenarioName || null,
        fault: reqFault,
        body,
      });

      if (trySendFaultResponse(res, reqFault, matchedEp)) return;

      if (!matchedEp) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({
          error: 'MOCK_EXTERN_ENDPOINT_NOT_FOUND',
          method: req.method,
          path: parsedUrl.pathname,
        }));
        return;
      }

      const chosen = selectMockResponse(matchedEp, scenarioName);
      if (!chosen) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ error: 'MOCK_EXTERN_NO_RESPONSE_DEFINED', extern: matchedEp.extern }));
        return;
      }

      sendMatchedMockResponse(res, matchedEp, chosen);
    });
  });

  await new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    server.listen(port, host, () => {
      server.off('error', rejectStart);
      resolveStart();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;
  const distinctUrlKeys = [...new Set(endpoints.filter(e => e.urlKey).map(e => e.urlKey))].sort();
  const urlOverrides = Object.fromEntries(distinctUrlKeys.map(k => [k, `${baseUrl}/${encodeURIComponent(k)}`]));

  return {
    server,
    host,
    port: actualPort,
    baseUrl,
    mode: usingCounterpartyFixtures ? 'counterparty-fixtures' : 'canonical-fallback',
    endpoints,
    urlOverrides,
    jvmArgs: distinctUrlKeys.map(k => `-D${k}=${urlOverrides[k]}`),
    driftReport,
    capturedRequests,
    close: () => new Promise(resolveClose => server.close(() => resolveClose())),
  };
}
