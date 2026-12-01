// ReadSide & Projection Suite Bridge for scala-cqrs-play-service@2:
// Emits full 1.0 ReadSide / CQRS Projection families for every canonicalV2.structures.readModels[*]:
//   - #15 query-service                  -> application/readmodels/<view_snake>/<View>QueryService.scala
//   - #23 projection-repository-port     -> application/readmodels/<view_snake>/<View>Row.scala + repository/<View>ReadsideRepository.scala
//   - #24 projection-repository-impl     -> infrastructure/repositories/projection/<View>ReadsideRepositoryImpl.scala + <View>ReadsideSchema.scala
//   - #26 projection-apply-event         -> application/projection/handlers/<View>ApplyEvent.scala + *Semantics.scala + *ProjectionModule.scala
//   - #27 projection                     -> application/readmodels/<view_snake>/<View>ReadsideProjection.scala
//   - #28 projection-handler             -> application/readmodels/<view_snake>/<View>ReadsideProjectionHandler.scala
//   - #38b readside-bootstrap            -> infrastructure/bootstrap/<View>ReadsideBootstrap.scala (wired into ApplicationBootstrap!)
import { family as projectionApplyEventFamily } from '../../../emitter/families/projection-apply-event.mjs';
import { resolveRuntimeProfile } from '../../runtime-profile.mjs';
import { toPascal } from '../codegen/onion-routes.mjs';
import { resolveCanonicalEventFields } from '../structure-loader.mjs';

function toSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toLowerCase();
}

function buildNominalIndex(canonicalV2) {
  const exactByName = new Map();
  for (const ex of canonicalV2.structures?.exactTypes ?? []) exactByName.set(ex.name, ex);
  const voByName = new Map();
  for (const vo of canonicalV2.structures?.valueObjects ?? []) voByName.set(vo.name, vo);
  return { exactByName, voByName };
}

function isNominalRecord(rt, nominalIdx) {
  return Boolean(
    rt?.kind === 'record'
    && rt.typeName
    && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)),
  );
}

function scalaTypeOf(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${scalaTypeOf(rt.element, nominalIdx)}]`;
    case 'sequence': return `Vector[${scalaTypeOf(rt.element, nominalIdx)}]`;
    case 'map': return `Map[String, ${scalaTypeOf(rt.value, nominalIdx)}]`;
    case 'record':
      if (isNominalRecord(rt, nominalIdx)) return rt.typeName;
      return 'String';
    default: return 'String';
  }
}

function defaultScalaExpr(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return '""';
  switch (rt.kind) {
    case 'int': return '0L';
    case 'bool': return 'false';
    case 'string': return '""';
    case 'decimal': return 'BigDecimal(0)';
    case 'optional': return 'None';
    case 'sequence': return `Vector.empty[${scalaTypeOf(rt.element, nominalIdx)}]`;
    case 'map': return `Map.empty[String, ${scalaTypeOf(rt.value, nominalIdx)}]`;
    case 'record': {
      if (rt.typeName && nominalIdx.exactByName.has(rt.typeName)) {
        return `${rt.typeName}.Zero`;
      }
      const vo = rt.typeName ? nominalIdx.voByName.get(rt.typeName) : null;
      if (vo) {
        const voFields = (vo.fields ?? []).length > 0
          ? vo.fields
          : [{ name: 'value', resolvedType: { kind: 'string' } }];
        return `${vo.name}(${voFields.map(ff => defaultScalaExpr(ff.resolvedType, nominalIdx)).join(', ')})`;
      }
      return '""';
    }
    default: return '""';
  }
}

function sqlColumnType(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return 'VARCHAR(255) NOT NULL DEFAULT \'\'';
  switch (rt.kind) {
    case 'int': return 'BIGINT NOT NULL DEFAULT 0';
    case 'bool': return 'BOOLEAN NOT NULL DEFAULT FALSE';
    case 'decimal': {
      const scale = Number.isInteger(rt.scale) && rt.scale >= 0 ? Math.max(6, rt.scale) : 6;
      return `DECIMAL(38, ${scale}) NOT NULL DEFAULT 0`;
    }
    case 'sequence': return 'TEXT NOT NULL DEFAULT \'[]\'';
    case 'map': return 'TEXT NOT NULL DEFAULT \'{}\'';
    case 'record':
      if (rt.typeName && nominalIdx.exactByName.has(rt.typeName)) return 'VARCHAR(128) NOT NULL DEFAULT \'\'';
      if (rt.typeName && nominalIdx.voByName.has(rt.typeName)) return 'TEXT NOT NULL DEFAULT \'{}\'';
      return 'VARCHAR(255) NOT NULL DEFAULT \'\'';
    case 'optional':
      switch (rt.element?.kind) {
        case 'int': return 'BIGINT NULL';
        case 'bool': return 'BOOLEAN NULL';
        case 'decimal': {
          const scale = Number.isInteger(rt.element?.scale) && rt.element.scale >= 0 ? Math.max(6, rt.element.scale) : 6;
          return `DECIMAL(38, ${scale}) NULL`;
        }
        case 'sequence':
        case 'map':
        case 'record': return 'TEXT NULL';
        default: return 'VARCHAR(512) NULL';
      }
    default: return 'VARCHAR(255) NOT NULL DEFAULT \'\'';
  }
}

function exactDecodeExpr(rawVar, ex) {
  if (ex.form === 'unit-decimal') {
    return `{ val parts = ${rawVar}.split("\\\\|", 2); if (parts.length == 2) scala.util.Try(BigDecimal(parts(0))).toOption.flatMap(a => ${ex.name}.create(a, parts(1)).toOption) else None }`;
  }
  return `scala.util.Try(BigDecimal(${rawVar})).toOption.flatMap(a => ${ex.name}.create(a).toOption)`;
}

function exactEncodeExpr(valExpr, ex) {
  const amtField = ex.amountField ?? (ex.form === 'unit-decimal' ? 'amount' : 'value');
  if (ex.form === 'unit-decimal') {
    const unitField = ex.unitField ?? 'currency';
    return `s"\${${valExpr}.${amtField}.bigDecimal.toPlainString}|\${${valExpr}.${unitField}}"`;
  }
  return `${valExpr}.${amtField}.bigDecimal.toPlainString`;
}

function jsEncodeExpr(valExpr, rt, nominalIdx, depth = 0) {
  if (!rt || typeof rt !== 'object') return `Json.toJson(${valExpr}.toString)`;
  const v = `v${depth}`;
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return `Json.toJson(${valExpr})`;
    case 'optional':
      return `${valExpr}.map(${v} => (${jsEncodeExpr(v, rt.element, nominalIdx, depth + 1)}): play.api.libs.json.JsValue).getOrElse(play.api.libs.json.JsNull)`;
    case 'sequence':
      return `play.api.libs.json.JsArray(${valExpr}.map(${v} => (${jsEncodeExpr(v, rt.element, nominalIdx, depth + 1)}): play.api.libs.json.JsValue))`;
    case 'map':
      return `play.api.libs.json.JsObject(${valExpr}.map { case (k${depth}, ${v}) => k${depth} -> ((${jsEncodeExpr(v, rt.value, nominalIdx, depth + 1)}): play.api.libs.json.JsValue) }.toSeq)`;
    case 'record': {
      const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
      if (ex) return `play.api.libs.json.JsString(${exactEncodeExpr(valExpr, ex)})`;
      const vo = rt.typeName ? nominalIdx.voByName.get(rt.typeName) : null;
      if (vo) {
        const voFields = (vo.fields ?? []).length > 0 ? vo.fields : [{ name: 'value', resolvedType: { kind: 'string' } }];
        return `Json.obj(${voFields.map(ff => `${JSON.stringify(ff.name)} -> ((${jsEncodeExpr(`${valExpr}.${ff.name}`, ff.resolvedType, nominalIdx, depth + 1)}): play.api.libs.json.JsValue)`).join(', ')})`;
      }
      return `Json.toJson(${valExpr}.toString)`;
    }
    default:
      return `Json.toJson(${valExpr}.toString)`;
  }
}

function jsDecodeExpr(jsExpr, rt, nominalIdx, { isLookup = false, depth = 0 } = {}) {
  if (!rt || typeof rt !== 'object') return `${jsExpr}.asOpt[String].getOrElse("")`;
  const j = `j${depth}`;
  switch (rt.kind) {
    case 'int': return `${jsExpr}.asOpt[Long].getOrElse(0L)`;
    case 'bool': return `${jsExpr}.asOpt[Boolean].getOrElse(false)`;
    case 'string': return `${jsExpr}.asOpt[String].getOrElse("")`;
    case 'decimal': return `${jsExpr}.asOpt[BigDecimal].getOrElse(BigDecimal(0))`;
    case 'optional': {
      const optSrc = isLookup ? `${jsExpr}.toOption` : `Option(${jsExpr})`;
      return `${optSrc}.filter(_ != play.api.libs.json.JsNull).map(${j} => ${jsDecodeExpr(j, rt.element, nominalIdx, { isLookup: false, depth: depth + 1 })})`;
    }
    case 'sequence':
      return `${jsExpr}.asOpt[Vector[play.api.libs.json.JsValue]].map(_.map(${j} => ${jsDecodeExpr(j, rt.element, nominalIdx, { isLookup: false, depth: depth + 1 })})).getOrElse(${defaultScalaExpr(rt, nominalIdx)})`;
    case 'map':
      return `${jsExpr}.asOpt[Map[String, play.api.libs.json.JsValue]].map(_.map { case (k${depth}, ${j}) => k${depth} -> ${jsDecodeExpr(j, rt.value, nominalIdx, { isLookup: false, depth: depth + 1 })} }).getOrElse(${defaultScalaExpr(rt, nominalIdx)})`;
    case 'record': {
      const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
      if (ex) {
        return `${jsExpr}.asOpt[String].flatMap(s${depth} => ${exactDecodeExpr(`s${depth}`, ex)}).getOrElse(${ex.name}.Zero)`;
      }
      const vo = rt.typeName ? nominalIdx.voByName.get(rt.typeName) : null;
      if (vo) {
        const voFields = (vo.fields ?? []).length > 0 ? vo.fields : [{ name: 'value', resolvedType: { kind: 'string' } }];
        return `${vo.name}(${voFields.map(ff => `${ff.name} = ${jsDecodeExpr(`(${jsExpr} \\ ${JSON.stringify(ff.name)})`, ff.resolvedType, nominalIdx, { isLookup: true, depth: depth + 1 })}`).join(', ')})`;
      }
      return `${jsExpr}.asOpt[String].getOrElse("")`;
    }
    default:
      return `${jsExpr}.asOpt[String].getOrElse("")`;
  }
}

function typeHasNestedOptional(rt, insideContainer = false) {
  if (!rt || typeof rt !== 'object') return false;
  if (rt.kind === 'optional') return insideContainer || typeHasNestedOptional(rt.element, true);
  if (rt.kind === 'sequence') return typeHasNestedOptional(rt.element, true);
  if (rt.kind === 'map') return typeHasNestedOptional(rt.value, true);
  return false;
}

function needsExplicitJsCodec(rt, nominalIdx) {
  return typeUsesNominal(rt, nominalIdx) || typeHasNestedOptional(rt, false);
}

function rsGetterExpr(f, nominalIdx) {
  const col = toSnake(f.name);
  const rt = f.resolvedType;
  switch (rt?.kind) {
    case 'int': return `rs.long("${col}")`;
    case 'bool': return `rs.boolean("${col}")`;
    case 'decimal': return `Option(rs.bigDecimal("${col}")).map(BigDecimal(_)).getOrElse(BigDecimal(0))`;
    case 'sequence':
    case 'map':
      return needsExplicitJsCodec(rt, nominalIdx)
        ? `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => scala.util.Try(${jsDecodeExpr('Json.parse(raw)', rt, nominalIdx)}).getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw"))).getOrElse(${defaultScalaExpr(rt, nominalIdx)})`
        : `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => scala.util.Try(Json.parse(raw).as[${scalaTypeOf(rt, nominalIdx)}]).getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw"))).getOrElse(${defaultScalaExpr(rt, nominalIdx)})`;
    case 'record': {
      const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
      if (ex) {
        return `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => ${exactDecodeExpr('raw', ex)}.getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw"))).getOrElse(${ex.name}.Zero)`;
      }
      if (rt.typeName && nominalIdx.voByName.has(rt.typeName)) {
        return `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => scala.util.Try(${jsDecodeExpr('Json.parse(raw)', rt, nominalIdx)}).getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw"))).getOrElse(${defaultScalaExpr(rt, nominalIdx)})`;
      }
      return `rs.string("${col}")`;
    }
    case 'optional': {
      const el = rt.element;
      switch (el?.kind) {
        case 'int': return `rs.longOpt("${col}")`;
        case 'bool': return `rs.booleanOpt("${col}")`;
        case 'decimal': return `rs.bigDecimalOpt("${col}").map(BigDecimal(_))`;
        case 'sequence':
        case 'map':
          return `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => scala.util.Try(${jsDecodeExpr('Json.parse(raw)', el, nominalIdx)}).getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw")))`;
        case 'record': {
          const ex = el.typeName ? nominalIdx.exactByName.get(el.typeName) : null;
          if (ex) return `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => ${exactDecodeExpr('raw', ex)}.getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw")))`;
          if (el.typeName && nominalIdx.voByName.has(el.typeName)) {
            return `rs.stringOpt("${col}").map(_.trim).filter(_.nonEmpty).map(raw => scala.util.Try(${jsDecodeExpr('Json.parse(raw)', el, nominalIdx)}).getOrElse(throw new IllegalStateException(s"corrupt ReadSide column ${col}: $raw")))`;
          }
          return `rs.stringOpt("${col}")`;
        }
        default: return `rs.stringOpt("${col}")`;
      }
    }
    default: return `rs.string("${col}")`;
  }
}

function sqlBindExpr(f, nominalIdx) {
  const rt = f.resolvedType;
  if (rt?.kind === 'sequence' || rt?.kind === 'map') {
    return needsExplicitJsCodec(rt, nominalIdx)
      ? `Json.stringify(${jsEncodeExpr(`row.${f.name}`, rt, nominalIdx)})`
      : `Json.stringify(Json.toJson(row.${f.name}))`;
  }
  if (rt?.kind === 'record') {
    const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
    if (ex) return exactEncodeExpr(`row.${f.name}`, ex);
    if (rt.typeName && nominalIdx.voByName.has(rt.typeName)) {
      return `Json.stringify(${jsEncodeExpr(`row.${f.name}`, rt, nominalIdx)})`;
    }
  }
  if (rt?.kind === 'optional') {
    const el = rt.element;
    if (el?.kind === 'sequence' || el?.kind === 'map') {
      return `row.${f.name}.map(optV => Json.stringify(${jsEncodeExpr('optV', el, nominalIdx, 1)}))`;
    }
    if (el?.kind === 'record') {
      const ex = el.typeName ? nominalIdx.exactByName.get(el.typeName) : null;
      if (ex) return `row.${f.name}.map(optV => ${exactEncodeExpr('optV', ex)})`;
      if (el.typeName && nominalIdx.voByName.has(el.typeName)) {
        return `row.${f.name}.map(optV => Json.stringify(${jsEncodeExpr('optV', el, nominalIdx, 1)}))`;
      }
    }
  }
  return `row.${f.name}`;
}

function needsJsonCodec(rowFields, nominalIdx) {
  return rowFields.some((f) => {
    const rt = f.resolvedType;
    const k = rt?.kind;
    if (k === 'sequence' || k === 'map') return true;
    if (k === 'record' && rt.typeName && nominalIdx.voByName.has(rt.typeName)) return true;
    if (k === 'optional') {
      const ek = rt.element?.kind;
      if (ek === 'sequence' || ek === 'map') return true;
      if (ek === 'record' && rt.element.typeName && nominalIdx.voByName.has(rt.element.typeName)) return true;
    }
    return false;
  });
}

function typeUsesNominal(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return false;
  if (isNominalRecord(rt, nominalIdx)) return true;
  if (rt.kind === 'optional' || rt.kind === 'sequence') return typeUsesNominal(rt.element, nominalIdx);
  if (rt.kind === 'map') return typeUsesNominal(rt.value, nominalIdx);
  return false;
}

const SCOPING_ID_FIELDS = new Set(['tenantId', 'orgId', 'organizationId', 'workspaceId']);
const SQL_RESERVED_WORDS = new Set([
  'order', 'user', 'group', 'select', 'table', 'key', 'value', 'index', 'date', 'timestamp',
  'from', 'where', 'limit', 'offset', 'check', 'default', 'constraint', 'primary', 'foreign',
  'references', 'column', 'create', 'drop', 'alter', 'insert', 'update', 'delete', 'values',
  'set', 'into', 'and', 'or', 'not', 'null', 'true', 'false', 'in', 'is', 'as', 'on', 'join',
  'left', 'right', 'inner', 'outer', 'case', 'when', 'then', 'else', 'end',
]);
function quoteSqlIdent(col) {
  return SQL_RESERVED_WORDS.has(String(col).toLowerCase()) ? `"${col}"` : col;
}

function buildRowFieldsAndKey(rm) {
  const fields = (rm.fields ?? []).map(f => ({
    name: f.name,
    resolvedType: f.resolvedType ?? { kind: 'string' },
    source: f.source ?? null,
  }));
  const isString = f => (f.resolvedType?.kind ?? 'string') === 'string';
  // F7 fix: prefer aggregateIdentity -> id -> entity *Id (excluding tenantId/orgId scoping columns) -> fallback *Id
  const existingKey = fields.find(f => f.source === 'aggregateIdentity' && isString(f))
    ?? fields.find(f => f.name === 'id' && isString(f))
    ?? fields.find(f => f.name.endsWith('Id') && !SCOPING_ID_FIELDS.has(f.name) && isString(f))
    ?? fields.find(f => f.name.endsWith('Id') && isString(f));
  if (existingKey) {
    return { rowFields: fields, keyField: existingKey.name };
  }
  const taken = new Set(fields.map(f => f.name));
  let synthName = 'rowKey';
  if (!taken.has('id')) synthName = 'id';
  else if (!taken.has('persistenceId')) synthName = 'persistenceId';
  fields.unshift({ name: synthName, resolvedType: { kind: 'string' }, synthetic: true });
  return { rowFields: fields, keyField: synthName };
}

/**
 * Emit full ReadSide / Projection Suite for all canonicalV2.structures.readModels[*].
 */

function literalDefaultScalaExpr(rawVal, rt, nominalIdx) {
  if (rawVal === undefined || rawVal === null || !rt || typeof rt !== 'object') {
    return defaultScalaExpr(rt, nominalIdx);
  }
  if (rt.kind === 'optional') {
    if (rawVal === '' || rawVal === 'None') return 'None';
    return `Some(${literalDefaultScalaExpr(rawVal, rt.element, nominalIdx)})`;
  }
  switch (rt.kind) {
    case 'string':
      return JSON.stringify(String(rawVal));
    case 'bool': {
      if (typeof rawVal === 'boolean') return rawVal ? 'true' : 'false';
      const s = String(rawVal).trim().toLowerCase();
      if (s === 'true') return 'true';
      if (s === 'false') return 'false';
      return defaultScalaExpr(rt, nominalIdx);
    }
    case 'int': {
      const n = String(rawVal).trim().replace(/\.0+$/u, '');
      return /^-?\d+$/u.test(n) ? `${n}L` : defaultScalaExpr(rt, nominalIdx);
    }
    case 'decimal': {
      const n = String(rawVal).trim();
      return /^-?\d+(?:\.\d+)?$/u.test(n) ? `BigDecimal(${JSON.stringify(n)})` : defaultScalaExpr(rt, nominalIdx);
    }
    default:
      return defaultScalaExpr(rt, nominalIdx);
  }
}

function adaptEventFieldExpr(evFieldName, evFieldType, rmFieldType, nominalIdx) {
  if (rmFieldType?.kind === 'optional' && evFieldType && evFieldType.kind !== 'optional') {
    return `Some(e.${evFieldName})`;
  }
  if (rmFieldType && rmFieldType.kind !== 'optional' && evFieldType?.kind === 'optional') {
    return `e.${evFieldName}.getOrElse(${defaultScalaExpr(rmFieldType, nominalIdx)})`;
  }
  return `e.${evFieldName}`;
}

function compileReadsideFoldExpr(expr, { targetType, evFields, rmFieldByStateField, baseExpr, nominalIdx }) {
  if (!expr || typeof expr !== 'object') return null;

  const compileRaw = (node, expectedType) => {
    if (!node || typeof node !== 'object') return null;
    switch (node.kind) {
      case 'none':
        return { code: 'None', isOptional: true };
      case 'string':
        return { code: JSON.stringify(String(node.value ?? '')), isOptional: false };
      case 'boolean':
        return { code: node.value ? 'true' : 'false', isOptional: false };
      case 'literal': {
        const v = node.value;
        if (typeof v === 'string') return { code: JSON.stringify(v), isOptional: false };
        if (typeof v === 'boolean') return { code: v ? 'true' : 'false', isOptional: false };
        if (typeof v === 'number') {
          const eff = expectedType?.kind === 'optional' ? expectedType.element : expectedType;
          return {
            code: eff?.kind === 'decimal' ? `BigDecimal(${JSON.stringify(String(v))})` : `${Math.trunc(v)}L`,
            isOptional: false,
          };
        }
        return null;
      }
      case 'number': {
        const eff = expectedType?.kind === 'optional' ? expectedType.element : expectedType;
        const raw = String(node.value ?? '0');
        if (eff?.kind === 'decimal' || (Number.isInteger(node.scale) && node.scale > 0)) {
          return { code: `BigDecimal(${JSON.stringify(raw)})`, isOptional: false };
        }
        return { code: `${raw.replace(/\.0+$/u, '')}L`, isOptional: false };
      }
      case 'var': {
        const evFieldDef = evFields.find(ef => ef.name === node.name);
        if (!evFieldDef) return null;
        return {
          code: `e.${evFieldDef.name}`,
          isOptional: evFieldDef.resolvedType?.kind === 'optional',
          resolvedType: evFieldDef.resolvedType ?? null,
        };
      }
      case 'member': {
        const refField = rmFieldByStateField.get(node.field);
        if (!refField) return null;
        return {
          code: `${baseExpr}.${refField.name}`,
          isOptional: refField.resolvedType?.kind === 'optional',
          resolvedType: refField.resolvedType ?? null,
        };
      }
      case 'neg': {
        const inner = compileRaw(node.argument, expectedType);
        if (!inner) return null;
        return { code: `(-(${inner.code}))`, isOptional: false };
      }
      case 'arith': {
        const eff = expectedType?.kind === 'optional' ? expectedType.element : expectedType;
        const left = compileRaw(node.left, eff);
        const right = compileRaw(node.right, eff);
        if (!left || !right) return null;
        let lCode = left.code;
        let rCode = right.code;
        if (eff?.kind === 'decimal') {
          if (left.resolvedType?.kind === 'int') lCode = `BigDecimal(${lCode})`;
          if (right.resolvedType?.kind === 'int') rCode = `BigDecimal(${rCode})`;
        }
        return { code: `(${lCode} ${node.op} ${rCode})`, isOptional: false, resolvedType: eff };
      }
      case 'call': {
        if ((node.name === 'len' || node.name === 'count') && Array.isArray(node.args) && node.args.length === 1) {
          const arg = compileRaw(node.args[0], null);
          if (!arg) return null;
          return { code: `${arg.code}.size.toLong`, isOptional: false, resolvedType: { kind: 'int' } };
        }
        if (node.name === 'sum' && Array.isArray(node.args) && node.args.length === 1) {
          const arg = compileRaw(node.args[0], null);
          if (!arg) return null;
          return {
            code: `${arg.code}.foldLeft(BigDecimal("0.00"))((a, b) => a + BigDecimal(b.toString))`,
            isOptional: false,
            resolvedType: { kind: 'decimal' },
          };
        }
        return null;
      }
      default:
        return null;
    }
  };

  const compiled = compileRaw(expr, targetType);
  if (!compiled) return null;

  if (targetType?.kind === 'optional') {
    if (compiled.isOptional || compiled.code === 'None') return compiled.code;
    return `Some(${compiled.code})`;
  }
  if (targetType && targetType.kind !== 'optional' && compiled.isOptional) {
    return `${compiled.code}.getOrElse(${defaultScalaExpr(targetType, nominalIdx)})`;
  }
  if (targetType?.kind === 'decimal' && compiled.resolvedType?.kind === 'int') {
    return `BigDecimal(${compiled.code})`;
  }
  return compiled.code;
}

export function resolveReadsideEventMappings(rm, canonicalV2, { packageName, nominalIdx = buildNominalIndex(canonicalV2), baseExpr = 'base', diagnostics = null } = {}) {
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  const eventFolds = canonicalV2.eventFolds ?? [];
  const evMap = new Map();

  // 1. Collect explicit `eventField:[Agg.]Event.field` mappings
  for (const f of rm.fields ?? []) {
    const src = String(f.source ?? '');
    const m = src.match(/^eventField:(?:([A-Za-z0-9_]+)\.)?([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$/u);
    if (!m) continue;
    let aggName = m[1] || rm.sourceAggregate;
    const evName = m[2];
    const evField = m[3];
    if (!aggName) {
      aggName = aggregates.find(a => (a.events ?? []).some(e => e.name === evName))?.name;
    }
    if (!aggName) continue;
    const key = `${aggName}.${evName}`;
    if (!evMap.has(key)) {
      evMap.set(key, {
        aggName,
        name: evName,
        fqn: `${packageName}.domain.entities.${aggName}Entity.${evName}`,
        applyForm: 'create',
        columns: [],
      });
    }
    const aggObj = aggregates.find(a => a.name === aggName);
    const evObj = (aggObj?.events ?? []).find(e => e.name === evName);
    const evFields = aggObj && evObj ? resolveCanonicalEventFields(aggObj, evObj) : (evObj?.fields ?? []);
    const evFieldDef = evFields.find(ef => ef.name === evField);
    const colValue = adaptEventFieldExpr(evField, evFieldDef?.resolvedType ?? null, f.resolvedType ?? null, nominalIdx);
    const entry = evMap.get(key);
    if (!entry.columns.some(c => c.name === f.name)) {
      entry.columns.push({ name: f.name, value: colValue, kind: 'eventField', eventField: evField, resolvedType: f.resolvedType ?? null });
    }
  }

  // 2. Always project `stateField:` folds and declared `sourceEvents` (including cross-aggregate `Agg.Event` refs!)
  const primaryAggObj = rm.sourceAggregate ? aggregates.find(a => a.name === rm.sourceAggregate) : null;
  const declaredEvRefs = Array.isArray(rm.sourceEvents) && rm.sourceEvents.length > 0
    ? rm.sourceEvents.map(String)
    : (primaryAggObj?.events ?? []).map(e => e.name);

  if (declaredEvRefs.length > 0) {
    const rmFieldByStateField = new Map();
    for (const f of rm.fields ?? []) {
      const sfMatch = String(f.source ?? '').match(/^stateField:([A-Za-z0-9_]+)$/u);
      if (sfMatch) rmFieldByStateField.set(sfMatch[1], f);
    }

    for (const evRef of declaredEvRefs) {
      let aggObj = null;
      let evName = evRef;
      if (evRef.includes('.')) {
        const [aName, eName] = evRef.split('.', 2);
        aggObj = aggregates.find(a => a.name === aName) ?? null;
        evName = eName;
      } else {
        aggObj = primaryAggObj ?? aggregates.find(a => (a.events ?? []).some(e => e.name === evRef)) ?? null;
      }
      if (!aggObj) continue;
      const evObj = (aggObj.events ?? []).find(e => e.name === evName);
      if (!evObj) continue;

      const key = `${aggObj.name}.${evName}`;
      if (!evMap.has(key)) {
        evMap.set(key, {
          aggName: aggObj.name,
          name: evName,
          fqn: `${packageName}.domain.entities.${aggObj.name}Entity.${evName}`,
          applyForm: 'create',
          columns: [],
        });
      }
      const entry = evMap.get(key);
      const evFields = resolveCanonicalEventFields(aggObj, evObj);

      // Apply `stateField:` folds only for events belonging to `rm.sourceAggregate`
      if (primaryAggObj && aggObj.name === primaryAggObj.name) {
        const fold = eventFolds.find(ef => ef.aggregate === aggObj.name && ef.event === evName);
        const foldAssigns = fold?.assignments ?? [];

        for (const f of rm.fields ?? []) {
          if (entry.columns.some(c => c.name === f.name)) continue;
          const sfMatch = String(f.source ?? '').match(/^stateField:([A-Za-z0-9_]+)$/u);
          if (!sfMatch) continue;
          const sfName = sfMatch[1];
          const rmFieldType = f.resolvedType ?? null;

          // Match canonical-v2 fold target `{ segments: ["state", sfName], index: null }` (plus legacy `a.field`/`a.target` fallback)
          const assign = foldAssigns.find(a => {
            if (a.target && typeof a.target === 'object' && Array.isArray(a.target.segments)) {
              if (a.target.index) return false;
              const segs = a.target.segments;
              let targetSf = null;
              if (segs.length > 1 && segs[0] === 'state') targetSf = segs[1];
              else if (segs.length === 1) targetSf = segs[0];
              return targetSf === sfName;
            }
            return a.field === sfName || a.target === sfName;
          });

          if (assign) {
            const compiled = compileReadsideFoldExpr(assign.value, {
              targetType: rmFieldType,
              evFields,
              rmFieldByStateField,
              baseExpr,
              nominalIdx,
            });
            if (compiled !== null) {
              entry.columns.push({ name: f.name, value: compiled, kind: 'fold', assignValue: assign.value, resolvedType: rmFieldType });
              continue;
            }
            diagnostics?.push({
              severity: 'warning',
              code: 'V2_READMODEL_FOLD_NOT_PROJECTABLE',
              message: `readModel "${rm.name}" column "${f.name}" tracks stateField:${sfName}, but the fold on "${aggObj.name}.${evName}" uses an expression the readside projector cannot compile; the column is left unchanged on that event`,
            });
            continue;
          }

          const evFieldDef = evFields.find(ef => ef.name === sfName);
          if (evFieldDef) {
            const colValue = adaptEventFieldExpr(sfName, evFieldDef.resolvedType ?? null, rmFieldType, nominalIdx);
            entry.columns.push({ name: f.name, value: colValue, kind: 'eventField', eventField: sfName, resolvedType: rmFieldType });
          }
        }
      }

      // Sibling eventField propagation: when a field declares `eventField:[Agg.]Ev1.evField` and another
      // subscribed event `Ev2` in `sourceEvents` carries the exact same field name with compatible kind,
      // project it generically onto `Ev2` as well (eliminates multi-event item/reconfirm no-ops).
      for (const f of rm.fields ?? []) {
        if (entry.columns.some(c => c.name === f.name)) continue;
        const m = String(f.source ?? '').match(/^eventField:(?:([A-Za-z0-9_]+)\.)?([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$/u);
        if (!m) continue;
        const evField = m[3];
        const evFieldDef = evFields.find(ef => ef.name === evField);
        if (!evFieldDef) continue;
        const rmKind = f.resolvedType?.kind === 'optional' ? f.resolvedType.element?.kind : f.resolvedType?.kind;
        const efKind = evFieldDef.resolvedType?.kind === 'optional' ? evFieldDef.resolvedType.element?.kind : evFieldDef.resolvedType?.kind;
        if (rmKind && efKind && rmKind !== efKind) continue;
        const colValue = adaptEventFieldExpr(evField, evFieldDef.resolvedType ?? null, f.resolvedType ?? null, nominalIdx);
        entry.columns.push({ name: f.name, value: colValue, kind: 'eventField', eventField: evField, resolvedType: f.resolvedType ?? null });
        // Widening an explicit declaration is a heuristic: keep it auditable at info level.
        diagnostics?.push({
          severity: 'info',
          code: 'V2_READMODEL_EVENTFIELD_PROPAGATED',
          message: `readModel "${rm.name}" column "${f.name}" (declared ${f.source}) is also projected from sibling subscribed event "${aggObj.name}.${evName}" (same-named, same-kind event field)`,
        });
      }
    }
  }

  return [...evMap.values()];
}

export function emitV1ReadsideSuite(canonicalV2, { packageName = 'example.v2', runtimeProfile = null } = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const rp = resolveRuntimeProfile({ runtimeProfile });
  const pkgDir = packageName.split('.').join('/');
  const readModels = canonicalV2.structures?.readModels ?? [];
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  const nominalIdx = buildNominalIndex(canonicalV2);
  const files = {};
  const readsideProjections = [];
  const familiesUsed = [];
  const handwrittenFiles = {};
  const diagnostics = [];
  let projectionModuleClass = null;

  if (readModels.length === 0) {
    return { files, handwrittenFiles, readsideProjections, projectionModuleClass, familiesUsed, diagnostics };
  }

  const validApplyViews = [];
  const canUseApplyEventPkg = packageName.split('.').every(p => /^[a-z][a-zA-Z0-9]*$/u.test(p));

  for (const rm of readModels) {
    const rawPascal = toPascal(rm.name);
    const stem = rawPascal.replace(/View$/u, '');
    const viewName = `${stem}View`;
    const readsideName = `${stem}Readside`;
    const subPkgSeg = toSnake(readsideName);
    const subpackage = `application.readmodels.${subPkgSeg}`;
    const subDir = `app/${pkgDir}/application/readmodels/${subPkgSeg}`;
    const tableName = `${toSnake(context)}_${toSnake(viewName)}`;
    const { rowFields, keyField } = buildRowFieldsAndKey(rm);
    const keyCol = toSnake(keyField);
    const knowledgeAnchor = `// @knowledge source:${docId}#/readModels/${rm.name}`;

    const derivedFields = (rm.fields ?? []).filter(f => String(f.source ?? '').startsWith('derived:'));
    const hasDerived = derivedFields.length > 0;

    // Only the handler-side pass reports diagnostics (the ApplyEvent pass resolves the same folds and
    // would duplicate every entry).
    const mappedEvents = resolveReadsideEventMappings(rm, canonicalV2, { packageName, nominalIdx, baseExpr: 'base', diagnostics });

    // Derive the exact set of aggregates this readside actually subscribes to so ApplicationBootstrap
    // only opens event-tag projections for relevant aggregates (prevents N_readsides x N_aggregates
    // TailableAwait cursor explosion / MongoDB connection-pool starvation).
    const sourceAggregates = [...new Set([
      ...mappedEvents.map(ev => ev.aggName).filter(Boolean),
      ...(mappedEvents.length === 0 && rm.sourceAggregate ? [rm.sourceAggregate] : []),
    ])];

    // Register for service-runtime (#38) ApplicationBootstrap wiring!
    readsideProjections.push({ name: readsideName, subpackage, hasDerived, sourceAggregates });
    const applyEventMappedEvents = resolveReadsideEventMappings(rm, canonicalV2, {
      packageName,
      nominalIdx,
      baseExpr: 'existing.getOrElse(sem.emptyRow)',
    });

    // 1. #23 ReadModel Row + Projection Repository Port
    const usesValues = rowFields.some(f => typeUsesNominal(f.resolvedType, nominalIdx));
    const valuesImport = usesValues ? [`import ${packageName}.domain.values._`] : [];
    const srcAggObj = rm.sourceAggregate ? aggregates.find(a => a.name === rm.sourceAggregate) : null;
    const aggStateFieldByName = new Map((srcAggObj?.stateFields ?? []).map(sf => [sf.name, sf]));
    const rowFieldDefs = rowFields.map(f => {
      const sfMatch = String(f.source ?? '').match(/^stateField:([A-Za-z0-9_]+)$/u);
      const aggSf = sfMatch ? aggStateFieldByName.get(sfMatch[1]) : null;
      const defExpr = aggSf && aggSf.defaultValue !== undefined && aggSf.defaultValue !== null
        ? literalDefaultScalaExpr(aggSf.defaultValue, f.resolvedType, nominalIdx)
        : defaultScalaExpr(f.resolvedType, nominalIdx);
      return `  ${f.name}: ${scalaTypeOf(f.resolvedType, nominalIdx)} = ${defExpr}`;
    });
    files[`${subDir}/${viewName}.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.${subpackage}`,
      '',
      ...valuesImport,
      `import ${rp.commonPackage}.CommonTypes.ReadModel`,
      '',
      `final case class ${viewName}(`,
      rowFieldDefs.join(',\n'),
      ') extends ReadModel',
      '',
    ].join('\n');

    const declaredQueries = (rm.queries ?? [])
      .map(q => ({ name: q.name, by: q.by, field: rowFields.find(f => f.name === q.by) }))
      .filter(q => q.field);
    const queryValuesImport = declaredQueries.some(q => typeUsesNominal(q.field.resolvedType, nominalIdx))
      ? [`import ${packageName}.domain.values._`]
      : [];
    const repoQueryDecls = declaredQueries.map(
      q => `  def ${q.name}(${q.by}: ${scalaTypeOf(q.field.resolvedType, nominalIdx)}): Future[Seq[${viewName}]]`,
    );
    const serviceQueryMethods = declaredQueries.flatMap(q => [
      '',
      `  def ${q.name}(${q.by}: ${scalaTypeOf(q.field.resolvedType, nominalIdx)}): Future[Seq[${viewName}]] =`,
      `    repository.${q.name}(${q.by})`,
    ]);

    files[`${subDir}/repository/${readsideName}Repository.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.${subpackage}.repository`,
      '',
      ...queryValuesImport,
      `import ${packageName}.${subpackage}.${viewName}`,
      'import scala.concurrent.Future',
      '',
      `trait ${readsideName}Repository {`,
      `  def findById(${keyField}: String): Future[Option[${viewName}]]`,
      `  def list(page: Int = 1, pageSize: Int = 50): Future[Seq[${viewName}]]`,
      ...repoQueryDecls,
      `  def upsert(row: ${viewName}): Future[Unit]`,
      `  def deleteById(${keyField}: String): Future[Unit]`,
      '}',
      '',
    ].join('\n');

    // 2. #15 Query Service (CQRS Read Side Application Service)
    files[`${subDir}/${viewName}QueryService.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.${subpackage}`,
      '',
      'import javax.inject.{Inject, Singleton}',
      ...queryValuesImport,
      `import ${packageName}.${subpackage}.repository.${readsideName}Repository`,
      'import scala.concurrent.Future',
      '',
      '@Singleton',
      `final class ${viewName}QueryService @Inject()(repository: ${readsideName}Repository) {`,
      `  def getById(${keyField}: String): Future[Option[${viewName}]] =`,
      `    repository.findById(${keyField})`,
      '',
      `  def list(page: Int = 1, pageSize: Int = 50): Future[Seq[${viewName}]] =`,
      '    repository.list(math.max(1, page), math.min(200, math.max(1, pageSize)))',
      ...serviceQueryMethods,
      '}',
      '',
    ].join('\n');

    // 2b. Pure framework-free DerivedSemantics trait + handwritten @cloze stub (when `derived:*` fields exist)
    if (hasDerived) {
      const derivedMethods = derivedFields.map(f => [
        `  // @knowledge ${f.source}`,
        `  def derive${toPascal(f.name)}(current: ${viewName}, event: Any): ${scalaTypeOf(f.resolvedType, nominalIdx)}`,
      ].join('\n'));
      files[`${subDir}/${readsideName}DerivedSemantics.scala`] = [
        knowledgeAnchor,
        `package ${packageName}.${subpackage}`,
        '',
        ...valuesImport,
        '',
        `/** Pure derived-field semantics hook for ${viewName} (generated for source: derived:* fields). */`,
        `trait ${readsideName}DerivedSemantics {`,
        ...derivedMethods,
        '}',
        '',
      ].join('\n');

      const derivedStubs = derivedFields.map(f => {
        const slotId = `readside:${rm.name}:${f.name}`;
        return [
          `  override def derive${toPascal(f.name)}(current: ${viewName}, event: Any): ${scalaTypeOf(f.resolvedType, nominalIdx)} = {`,
          `    // @cloze:start(${slotId})`,
          `    throw new UnsupportedOperationException("CLOZE_NOT_IMPLEMENTED: ${slotId} (${f.source})")`,
          `    // @cloze:end(${slotId})`,
          '  }',
        ].join('\n');
      });
      handwrittenFiles[`handwritten/scala/${pkgDir}/infrastructure/projection/${readsideName}DerivedSemanticsImpl.scala`] = [
        `// Handwritten derived-field semantics isolation zone for ${viewName}.`,
        '// Bound by GeneratedBindingsModule; truthsrc generate-v2 will never overwrite this file.',
        `package ${packageName}.infrastructure.projection`,
        '',
        ...valuesImport,
        `import ${packageName}.${subpackage}.{${viewName}, ${readsideName}DerivedSemantics}`,
        '',
        `final class ${readsideName}DerivedSemanticsImpl extends ${readsideName}DerivedSemantics {`,
        ...derivedStubs,
        '}',
        '',
      ].join('\n');
    }

    // 2c. Pure framework-free ReadSide Projector (zero Akka/Play/JDBC imports -> runs in standalone oracle & sbt!)
    const eventImports = [...new Set(mappedEvents.map(ev => `import ${packageName}.domain.entities.${ev.aggName}Entity`))];
    const projectorCases = mappedEvents.map(ev => {
      const assignments = ev.columns.map(c => `${c.name} = ${c.value}`).join(', ');
      const updatedExpr = assignments.length > 0 ? `base.copy(${assignments})` : 'base';
      if (hasDerived) {
        const derivedAssigns = derivedFields
          .map(f => `${f.name} = derived.derive${toPascal(f.name)}(updated, e)`)
          .join(', ');
        return [
          `      case e: ${ev.aggName}Entity.${ev.name} =>`,
          `        val updated = ${updatedExpr}`,
          `        Some(updated.copy(${derivedAssigns}))`,
        ].join('\n');
      }
      return [
        `      case e: ${ev.aggName}Entity.${ev.name} =>`,
        `        Some(${updatedExpr})`,
      ].join('\n');
    });

    files[`${subDir}/${readsideName}Projector.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.${subpackage}`,
      '',
      ...valuesImport,
      ...eventImports,
      '',
      hasDerived
        ? `final class ${readsideName}Projector(derived: ${readsideName}DerivedSemantics) {`
        : `final class ${readsideName}Projector() {`,
      `  def applyEvent(base: ${viewName}, event: Any): Option[${viewName}] =`,
      '    event match {',
      ...projectorCases,
      '      case _ => None',
      '    }',
      '}',
      '',
    ].join('\n');

    // 3. #28 Projection Handler (delegates to pure Projector; matches service-runtime ApplicationBootstrap `Bindings` contract!)
    const keyFieldMeta = rowFields.find(f => f.name === keyField) ?? null;
    const keyFieldIsEventSourced = Boolean(String(keyFieldMeta?.source ?? '').startsWith('eventField:'));
    const handlerCaseArms = mappedEvents.map(ev => {
      const evAgg = aggregates.find(a => a.name === ev.aggName);
      const evObj = (evAgg?.events ?? []).find(e => e.name === ev.name);
      const evFields = evAgg && evObj ? resolveCanonicalEventFields(evAgg, evObj) : [];
      const keyOnEvent = evFields.find(ef => ef.name === keyField && (ef.resolvedType?.kind ?? 'string') === 'string');
      const useEventKey = Boolean(keyOnEvent && (keyFieldIsEventSourced || keyField !== (evAgg?.idField ?? 'id')));
      const keyExpr = useEventKey
        ? `e.${keyField}`
        : 'envelope.persistenceId.split("\\\\|", 2).lastOption.getOrElse(envelope.persistenceId)';
      return [
        `      case e: ${ev.aggName}Entity.${ev.name} =>`,
        `        val entityKey = ${keyExpr}`,
        '        repository.findById(entityKey).flatMap { existing =>',
        `          val base = existing.getOrElse(${viewName}(${keyField} = entityKey))`,
        '          projector.applyEvent(base, e) match {',
        '            case Some(next) => repository.upsert(next).map(_ => Done)',
        '            case None => bindings.onUnmatchedEvent(envelope)',
        '          }',
        '        }',
      ].join('\n');
    });

    const handlerImports = [
      'import akka.Done',
      'import akka.projection.eventsourced.EventEnvelope',
      'import akka.projection.scaladsl.Handler',
      ...(hasDerived ? ['import javax.inject.{Inject, Singleton}'] : []),
      ...valuesImport,
      ...eventImports,
      `import ${packageName}.${subpackage}.repository.${readsideName}Repository`,
      'import scala.concurrent.{ExecutionContext, Future}',
    ];

    const bindingsBlock = hasDerived
      ? [
          `object ${readsideName}ProjectionHandler {`,
          '  /** Hook trait bound in DI for custom readside transformation or enrichment semantics. */',
          '  trait Bindings {',
          '    def onUnmatchedEvent(envelope: EventEnvelope[Any]): Future[Done] = Future.successful(Done)',
          `    def derivedSemantics: ${readsideName}DerivedSemantics`,
          '  }',
          '  @Singleton',
          `  final class DerivedBindings @Inject()(override val derivedSemantics: ${readsideName}DerivedSemantics) extends Bindings`,
          '}',
        ]
      : [
          `object ${readsideName}ProjectionHandler {`,
          '  /** Hook trait bound in DI for custom readside transformation or enrichment semantics. */',
          '  trait Bindings {',
          '    def onUnmatchedEvent(envelope: EventEnvelope[Any]): Future[Done] = Future.successful(Done)',
          '  }',
          '  object DefaultBindings extends Bindings',
          '}',
        ];

    const handlerCtor = hasDerived
      ? [
          `final class ${readsideName}ProjectionHandler(`,
          `  repository: ${readsideName}Repository,`,
          `  bindings: ${readsideName}ProjectionHandler.Bindings,`,
          '  eventDecoder: Any => Any = identity',
          ')(implicit ec: ExecutionContext) extends Handler[EventEnvelope[Any]] {',
          `  private val projector = new ${readsideName}Projector(bindings.derivedSemantics)`,
        ]
      : [
          `final class ${readsideName}ProjectionHandler(`,
          `  repository: ${readsideName}Repository,`,
          `  bindings: ${readsideName}ProjectionHandler.Bindings = ${readsideName}ProjectionHandler.DefaultBindings,`,
          '  eventDecoder: Any => Any = identity',
          ')(implicit ec: ExecutionContext) extends Handler[EventEnvelope[Any]] {',
          `  private val projector = new ${readsideName}Projector()`,
        ];

    const processBody = handlerCaseArms.length > 0
      ? [
          '  override def process(envelope: EventEnvelope[Any]): Future[Done] =',
          '    eventDecoder(envelope.event) match {',
          ...handlerCaseArms,
          '      case _ => bindings.onUnmatchedEvent(envelope)',
          '    }',
        ]
      : [
          '  override def process(envelope: EventEnvelope[Any]): Future[Done] =',
          '    bindings.onUnmatchedEvent(envelope)',
        ];

    files[`${subDir}/${readsideName}ProjectionHandler.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.${subpackage}`,
      '',
      ...handlerImports,
      '',
      ...bindingsBlock,
      '',
      ...handlerCtor,
      ...processBody,
      '}',
      '',
    ].join('\n');

    // 4. #27 Akka Projection Definition
    files[`${subDir}/${readsideName}Projection.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.${subpackage}`,
      '',
      'import akka.actor.typed.ActorSystem',
      'import akka.persistence.query.Offset',
      'import akka.projection.ProjectionId',
      'import akka.projection.eventsourced.EventEnvelope',
      'import akka.projection.eventsourced.scaladsl.EventSourcedProvider',
      'import akka.projection.jdbc.JdbcSession',
      'import akka.projection.jdbc.scaladsl.JdbcProjection',
      'import akka.projection.scaladsl.{AtLeastOnceProjection, SourceProvider}',
      `import ${packageName}.${subpackage}.repository.${readsideName}Repository`,
      'import scala.concurrent.ExecutionContext',
      '',
      `object ${readsideName}Projection {`,
      `  val ProjectionName: String = ${JSON.stringify(`${toSnake(context)}-${toSnake(readsideName)}`)};`,
      '',
      '  def sourceProvider(',
      '    system: ActorSystem[Nothing],',
      '    readJournalPluginId: String,',
      '    tag: String',
      '  ): SourceProvider[Offset, EventEnvelope[Any]] =',
      '    EventSourcedProvider.eventsByTag[Any](system, readJournalPluginId, tag)',
      '',
      '  def createHandler(',
      `    repository: ${readsideName}Repository,`,
      `    bindings: ${readsideName}ProjectionHandler.Bindings,`,
      '    eventDecoder: Any => Any = identity',
      `  )(implicit ec: ExecutionContext): ${readsideName}ProjectionHandler =`,
      `    new ${readsideName}ProjectionHandler(repository, bindings, eventDecoder)`,
      '',
      '  def projectionId(tag: String): ProjectionId =',
      '    ProjectionId(ProjectionName, tag)',
      '',
      '  def createProjection(',
      '    system: ActorSystem[Nothing],',
      '    readJournalPluginId: String,',
      '    tag: String,',
      `    repository: ${readsideName}Repository,`,
      `    bindings: ${readsideName}ProjectionHandler.Bindings,`,
      '    sessionFactory: () => JdbcSession,',
      '    eventDecoder: Any => Any = identity',
      '  )(implicit ec: ExecutionContext): AtLeastOnceProjection[Offset, EventEnvelope[Any]] =',
      '    JdbcProjection.atLeastOnceAsync(',
      '      projectionId = projectionId(tag),',
      '      sourceProvider = sourceProvider(system, readJournalPluginId, tag),',
      '      sessionFactory = sessionFactory,',
      '      handler = () => createHandler(repository, bindings, eventDecoder)',
      '    )(system)',
      '}',
      '',
    ].join('\n');

    // 5. #24 Projection Repository Implementation + Schema DDL (idiomatic Scala triple-quoted SQL!)
    const ddlCols = rowFields.map((f) => {
      const col = quoteSqlIdent(toSnake(f.name));
      const pk = f.name === keyField ? ' PRIMARY KEY' : '';
      return `      |  ${col} ${sqlColumnType(f.resolvedType, nominalIdx)}${pk}`;
    }).join(',\n');

    const quotedKeyCol = quoteSqlIdent(keyCol);
    const colNames = rowFields.map(f => quoteSqlIdent(toSnake(f.name)));
    const colPlaceholders = rowFields.map(f => `\${${sqlBindExpr(f, nominalIdx)}}`);
    const updateAssignments = rowFields.filter(f => f.name !== keyField).map(f => `${quoteSqlIdent(toSnake(f.name))} = EXCLUDED.${quoteSqlIdent(toSnake(f.name))}`).join(', ');
    const jsonImport = needsJsonCodec(rowFields, nominalIdx) ? ['import play.api.libs.json.Json'] : [];

    files[`app/${pkgDir}/infrastructure/repositories/projection/${readsideName}Schema.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.infrastructure.repositories.projection`,
      '',
      `object ${readsideName}Schema {`,
      `  val tableName: String = ${JSON.stringify(tableName)}`,
      '',
      '  val createTableDdl: String =',
      `    """|CREATE TABLE IF NOT EXISTS ${tableName} (`,
      ddlCols,
      '      |);""".stripMargin',
      '}',
      '',
    ].join('\n');

    files[`app/${pkgDir}/infrastructure/repositories/projection/${readsideName}RepositoryImpl.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.infrastructure.repositories.projection`,
      '',
      'import javax.inject.{Inject, Singleton}',
      ...valuesImport,
      `import ${packageName}.${subpackage}.${viewName}`,
      `import ${packageName}.${subpackage}.repository.${readsideName}Repository`,
      ...jsonImport,
      'import scalikejdbc._',
      'import scala.concurrent.{ExecutionContext, Future}',
      '',
      '@Singleton',
      `final class ${readsideName}RepositoryImpl @Inject()(implicit ec: ExecutionContext) extends ${readsideName}Repository {`,
      `  private def fromResultSet(rs: WrappedResultSet): ${viewName} =`,
      `    ${viewName}(`,
      rowFields.map(f => `      ${f.name} = ${rsGetterExpr(f, nominalIdx)}`).join(',\n'),
      '    )',
      '',
      `  override def findById(${keyField}: String): Future[Option[${viewName}]] = Future {`,
      '    DB.autoCommit { implicit session =>',
      `      sql"SELECT ${colNames.join(', ')} FROM ${tableName} WHERE ${quotedKeyCol} = $${keyField}"`,
      '        .map(fromResultSet)',
      '        .single()',
      '        .apply()',
      '    }',
      '  }',
      '',
      `  override def list(page: Int, pageSize: Int): Future[Seq[${viewName}]] = Future {`,
      '    val safeSize = math.max(1, pageSize)',
      '    val offset: Long = (math.max(1, page).toLong - 1L) * safeSize.toLong',
      '    DB.autoCommit { implicit session =>',
      `      sql"SELECT ${colNames.join(', ')} FROM ${tableName} ORDER BY ${quotedKeyCol} LIMIT $safeSize OFFSET $offset"`,
      '        .map(fromResultSet)',
      '        .list()',
      '        .apply()',
      '    }',
      '  }',
      '',
      ...declaredQueries.flatMap(q => {
        const paramType = scalaTypeOf(q.field.resolvedType, nominalIdx);
        const quotedCol = quoteSqlIdent(toSnake(q.field.name));
        const rt = q.field.resolvedType;
        let bindExpr = q.by;
        if (rt?.kind === 'record') {
          const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
          if (ex) bindExpr = exactEncodeExpr(q.by, ex);
        }
        const sqlParam = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(bindExpr) ? `$${bindExpr}` : `$${'{'}${bindExpr}}`;
        return [
          `  override def ${q.name}(${q.by}: ${paramType}): Future[Seq[${viewName}]] = Future {`,
          '    DB.autoCommit { implicit session =>',
          `      sql"SELECT ${colNames.join(', ')} FROM ${tableName} WHERE ${quotedCol} = ${sqlParam}"`,
          '        .map(fromResultSet)',
          '        .list()',
          '        .apply()',
          '    }',
          '  }',
          '',
        ];
      }),
      `  override def upsert(row: ${viewName}): Future[Unit] = Future {`,
      '    DB.localTx { implicit session =>',
      updateAssignments
        ? `      sql"""|INSERT INTO ${tableName} (${colNames.join(', ')})
            |VALUES (${colPlaceholders.join(', ')})
            |ON CONFLICT (${quotedKeyCol}) DO UPDATE SET ${updateAssignments}""".stripMargin.update().apply()`
        : `      sql"""|INSERT INTO ${tableName} (${colNames.join(', ')})
            |VALUES (${colPlaceholders.join(', ')})
            |ON CONFLICT (${quotedKeyCol}) DO NOTHING""".stripMargin.update().apply()`,
      '      ()',
      '    }',
      '  }',
      '',
      `  override def deleteById(${keyField}: String): Future[Unit] = Future {`,
      '    DB.localTx { implicit session =>',
      `      sql"DELETE FROM ${tableName} WHERE ${quotedKeyCol} = $${keyField}".update().apply()`,
      '      ()',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    // 6. #38b ReadSide Bootstrap trait (mixed into ApplicationBootstrap by 1.0 service-runtime!)
    files[`app/${pkgDir}/infrastructure/bootstrap/${readsideName}Bootstrap.scala`] = [
      knowledgeAnchor,
      `package ${packageName}.infrastructure.bootstrap`,
      '',
      'import akka.actor.typed.ActorSystem',
      'import akka.cluster.sharding.typed.scaladsl.ShardedDaemonProcess',
      'import akka.projection.ProjectionBehavior',
      `import ${packageName}.${subpackage}.{${readsideName}Projection, ${readsideName}ProjectionHandler}`,
      `import ${packageName}.${subpackage}.repository.${readsideName}Repository`,
      `import ${packageName}.infrastructure.persistence.{DomainEventDecoder, ScalikeJdbcProjectionSession}`,
      'import scala.concurrent.ExecutionContext',
      '',
      `trait ${readsideName}Bootstrap {`,
      `  protected def init${readsideName}Projection(`,
      '    system: ActorSystem[Nothing],',
      '    readJournalPluginId: String,',
      '    tags: Vector[String],',
      `    repository: ${readsideName}Repository,`,
      `    bindings: ${readsideName}ProjectionHandler.Bindings`,
      '  )(implicit ec: ExecutionContext): Unit = {',
      '    if (tags.nonEmpty && readJournalPluginId.nonEmpty && readJournalPluginId != "disabled") {',
      '      ShardedDaemonProcess(system).init[ProjectionBehavior.Command](',
      `        name = ${readsideName}Projection.ProjectionName,`,
      '        numberOfInstances = tags.size,',
      '        behaviorFactory = idx =>',
      '          ProjectionBehavior(',
      `            ${readsideName}Projection.createProjection(system, readJournalPluginId, tags(idx), repository, bindings, () => new ScalikeJdbcProjectionSession(), DomainEventDecoder.decode)`,
      '          ),',
      '        stopMessage = ProjectionBehavior.Stop',
      '      )',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    // Collect for real 1.0 #26 projection-apply-event family
    if (mappedEvents.length > 0 && canUseApplyEventPkg) {
      // Also emit the Table row companion expected by 1.0 #26 (`application.projection.repository.<Stem>Table.<ViewName>`)
      files[`app/${pkgDir}/application/projection/repository/${stem}Table.scala`] = [
        knowledgeAnchor,
        `package ${packageName}.application.projection.repository`,
        '',
        `object ${stem}Table {`,
        `  type ${viewName} = ${packageName}.${subpackage}.${viewName}`,
        `  val ${viewName} = ${packageName}.${subpackage}.${viewName}`,
        '}',
        '',
      ].join('\n');

      validApplyViews.push({
        viewLabel: rm.description || viewName,
        viewName,
        tableObject: `${stem}Table`,
        kernelClass: `${stem}ApplyEvent`,
        semanticsFace: `${stem}ApplyEventSemantics`,
        semanticsImpl: `${stem}ApplyEventSemanticsImpl`,
        identityScheme: null,
        hooks: ['emptyRow'],
        kernelHelpers: [],
        events: applyEventMappedEvents.map(ev => ({
          name: ev.name,
          fqn: ev.fqn,
          applyForm: ev.applyForm,
          columns: ev.columns.map(c => ({ name: c.name, value: c.value })),
        })),
      });

      // Handwritten isolation zone implementation for #26 <Stem>ApplyEventSemantics (never overwritten once created)
      handwrittenFiles[`handwritten/scala/${pkgDir}/infrastructure/projection/${stem}ApplyEventSemanticsImpl.scala`] = [
        `// Handwritten readside business-semantics isolation zone for ${viewName} (family #26).`,
        `// Bound by ${toPascal(context)}ProjectionModule; truthsrc generate-v2 will never overwrite this file.`,
        `package ${packageName}.infrastructure.projection`,
        '',
        `import ${packageName}.application.projection.handlers.${stem}ApplyEventSemantics`,
        `import ${packageName}.application.projection.repository.${stem}Table.${viewName}`,
        '',
        `final class ${stem}ApplyEventSemanticsImpl extends ${stem}ApplyEventSemantics {`,
        `  override def emptyRow: ${viewName} = ${viewName}()`,
        '}',
        '',
      ].join('\n');
    }
  }

  familiesUsed.push(
    'query-service',
    'projection-repository-port',
    'projection-repository-implementation',
    'projection',
    'projection-handler',
    'readside-bootstrap',
  );

  // 7. Invoke real 1.0 #26 projection-apply-event family whenever eventField mappings exist
  if (validApplyViews.length > 0) {
    try {
      const moduleName = `${toPascal(context)}ProjectionModule`;
      const paeOut = projectionApplyEventFamily.renderAll({
        schemaVersion: 'truthsrc.projection-apply-event-input/v1',
        basePackage: packageName,
        moduleName,
        views: validApplyViews,
        supplied: [],
      });
      Object.assign(files, paeOut);
      familiesUsed.push('projection-apply-event');
      projectionModuleClass = `${packageName}.infrastructure.bootstrap.${moduleName}`;
    } catch {
      // Fail-open if a readModel has non-standard eventField mappings; standard ReadSide projection files remain emitted.
    }
  }

  return { files, handwrittenFiles, readsideProjections, projectionModuleClass, familiesUsed, diagnostics };
}
