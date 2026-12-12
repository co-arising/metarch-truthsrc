// Shared type compatibility, formatting, and default-value validation for co-arising 2.0
// (used across structure-loader, EARS binder, and v2 data-lineage verification).

function formatStringType(t) {
  const base = t.typeName ?? 'String';
  if (Array.isArray(t.enumValues) && t.enumValues.length > 0) {
    return `${base}[${t.enumValues.join('|')}]`;
  }
  return base;
}

const SIMPLE_TYPE_LABELS = {
  int: 'Int',
  bool: 'Bool',
  record: 'Record',
};

export function formatType(t) {
  if (!t || typeof t !== 'object') return 'unknown';
  if (t.kind in SIMPLE_TYPE_LABELS) return t.typeName ?? SIMPLE_TYPE_LABELS[t.kind];
  switch (t.kind) {
    case 'decimal': return t.typeName ?? (t.scale !== undefined ? `Decimal(${t.scale})` : 'Decimal');
    case 'string': return formatStringType(t);
    case 'none': return 'None';
    case 'optional': return `Optional[${formatType(t.element)}]`;
    case 'sequence': return `Seq[${formatType(t.element)}]`;
    case 'map': return `Map[${formatType(t.key)}, ${formatType(t.value)}]`;
    default: return t.kind ?? 'unknown';
  }
}

function isNominalString(t) {
  return t?.kind === 'string' && Boolean(t.nominal) && Boolean(t.typeName) && t.typeName !== 'String';
}

function areRecordsCompatible(actual, expected, opts) {
  if (actual.typeName && expected.typeName && actual.typeName !== expected.typeName) {
    return false;
  }
  const aFields = actual.fields ?? {};
  const eFields = expected.fields ?? {};
  const aKeys = Object.keys(aFields);
  const eKeys = Object.keys(eFields);
  if (aKeys.length !== eKeys.length) return false;
  for (const k of eKeys) {
    if (!Object.hasOwn(aFields, k)) return false;
    if (!isTypeCompatible(aFields[k], eFields[k], opts)) return false;
  }
  return true;
}

function checkOptionalCompatibility(actual, expected, opts) {
  if (actual.kind === 'none') return expected.kind === 'optional';
  if (expected.kind === 'none') return actual.kind === 'optional';
  if (expected.kind === 'optional') {
    if (actual.kind === 'optional') return isTypeCompatible(actual.element, expected.element, opts);
    return Boolean(opts.allowOptionalWrap) && isTypeCompatible(actual, expected.element, opts);
  }
  if (actual.kind === 'optional') return false;
  return null;
}

function checkUnitDecimalProjection(actual, expected, opts) {
  if (!opts.allowUnitDecimalUnwrap || actual.kind !== 'record' || actual.exactForm !== 'unit-decimal' || expected.kind !== 'decimal') {
    return null;
  }
  const amountField = Object.values(actual.fields ?? {}).find(f => f?.kind === 'decimal');
  if (!amountField) return null;
  return isTypeCompatible(amountField, expected, { ...opts, allowUnitDecimalUnwrap: false });
}

function checkNumericCompatibility(actual, expected, opts) {
  const unitDecimalResult = checkUnitDecimalProjection(actual, expected, opts);
  if (unitDecimalResult !== null) return unitDecimalResult;

  if (actual.kind === 'int' && expected.kind === 'int') return true;
  if (actual.kind === 'decimal' && expected.kind === 'decimal') {
    const exactScale = opts.exactScale ?? true;
    if (exactScale && actual.scale !== undefined && expected.scale !== undefined) {
      return actual.scale === expected.scale;
    }
    return true;
  }
  const isIntDecimalPair = (actual.kind === 'int' && expected.kind === 'decimal')
    || (actual.kind === 'decimal' && expected.kind === 'int');
  if (opts.allowNumericPromotion && isIntDecimalPair) return true;
  return null;
}

function areStringsCompatible(actual, expected, strictNominal) {
  const aNom = isNominalString(actual);
  const eNom = isNominalString(expected);
  if (aNom && eNom && actual.typeName !== expected.typeName) return false;
  if (strictNominal && aNom !== eNom) return false;
  const aEnum = Array.isArray(actual.enumValues) && actual.enumValues.length > 0 ? actual.enumValues : null;
  const eEnum = Array.isArray(expected.enumValues) && expected.enumValues.length > 0 ? expected.enumValues : null;
  if (aEnum && eEnum) {
    const allowed = new Set(eEnum);
    return aEnum.every(v => allowed.has(v));
  }
  return true;
}

/**
 * Determine whether a value of type `actual` can safely flow into a slot of type `expected`.
 *
 * Options:
 * - allowOptionalWrap: allow `T` to flow into `Optional[T]` (e.g. `post: opt' = val`)
 * - allowNumericPromotion: allow `Int` <-> `Decimal` (e.g. comparisons / arithmetic expressions)
 * - exactScale: when both are `Decimal` with explicit scale, require identical scale
 * - strictNominal: when true, disallow plain `String` <-> `NominalId` without matching typeName
 * - allowUnitDecimalUnwrap: allow unit-decimal `Money` to project its inner amount into `Decimal`
 */
export function isTypeCompatible(actual, expected, opts = {}) {
  if (!actual || !expected) return true;
  if (actual.kind === 'unknown' || expected.kind === 'unknown') return true;

  const optResult = checkOptionalCompatibility(actual, expected, opts);
  if (optResult !== null) return optResult;

  const numResult = checkNumericCompatibility(actual, expected, opts);
  if (numResult !== null) return numResult;

  if (actual.kind !== expected.kind) return false;

  switch (actual.kind) {
    case 'bool':
      return true;
    case 'string':
      return areStringsCompatible(actual, expected, Boolean(opts.strictNominal));
    case 'sequence':
      return isTypeCompatible(actual.element, expected.element, opts);
    case 'map':
      return isTypeCompatible(actual.key, expected.key, opts)
        && isTypeCompatible(actual.value, expected.value, opts);
    case 'record':
      return areRecordsCompatible(actual, expected, opts);
    default:
      return true;
  }
}

function validateStringDefault(defaultValue, resolvedType) {
  if (typeof defaultValue !== 'string') {
    return `expected string default for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
  }
  if (Array.isArray(resolvedType.enumValues) && resolvedType.enumValues.length > 0 && !resolvedType.enumValues.includes(defaultValue)) {
    return `default ${JSON.stringify(defaultValue)} is outside declared closed enum [${resolvedType.enumValues.join(', ')}]`;
  }
  return null;
}

function validateDecimalDefault(defaultValue, resolvedType) {
  if (typeof defaultValue === 'number' && Number.isFinite(defaultValue)) return null;
  if (typeof defaultValue === 'string' && /^-?\d+(?:\.\d+)?$/u.test(defaultValue.trim())) return null;
  return `expected numeric/decimal string default for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
}

const DEFAULT_VALIDATORS = {
  int(defaultValue, resolvedType) {
    if (typeof defaultValue === 'number' && Number.isInteger(defaultValue)) return null;
    return `expected integer default for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
  },
  bool(defaultValue, resolvedType) {
    if (typeof defaultValue === 'boolean') return null;
    return `expected boolean default for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
  },
  decimal: validateDecimalDefault,
  string: validateStringDefault,
  sequence(defaultValue, resolvedType) {
    if (!Array.isArray(defaultValue)) {
      return `expected array default for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
    }
    for (const [i, v] of defaultValue.entries()) {
      const err = validateDefaultValue(v, resolvedType.element);
      if (err) return `sequence default[${i}]: ${err}`;
    }
    return null;
  },
  map(defaultValue, resolvedType) {
    // Allow both {} and legacy YAML shorthand [] for empty map defaults
    if (Array.isArray(defaultValue) && defaultValue.length === 0) return null;
    if (!defaultValue || typeof defaultValue !== 'object' || Array.isArray(defaultValue)) {
      return `expected map default ({} or []) for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
    }
    for (const [k, v] of Object.entries(defaultValue)) {
      const keyErr = validateDefaultValue(k, resolvedType.key ?? { kind: 'string' });
      if (keyErr) return `map default key ${JSON.stringify(k)}: ${keyErr}`;
      const valErr = validateDefaultValue(v, resolvedType.value);
      if (valErr) return `map default[${JSON.stringify(k)}]: ${valErr}`;
    }
    return null;
  },
  record(defaultValue, resolvedType) {
    if (typeof defaultValue === 'object' && !Array.isArray(defaultValue)) return null;
    return `expected record object default for ${formatType(resolvedType)}, got ${JSON.stringify(defaultValue)}`;
  },
};

/**
 * Validate that a YAML default value matches its resolved field type (and closed enum if present).
 * Returns null if valid, or a descriptive error reason string if invalid.
 */
export function validateDefaultValue(defaultValue, resolvedType) {
  if (defaultValue === undefined || !resolvedType || resolvedType.kind === 'unknown') return null;

  if (resolvedType.kind === 'optional') {
    if (defaultValue === null || defaultValue === 'null' || defaultValue === 'none') return null;
    return validateDefaultValue(defaultValue, resolvedType.element);
  }

  if (defaultValue === null) {
    return `cannot assign null default to non-optional type ${formatType(resolvedType)}`;
  }

  const validator = DEFAULT_VALIDATORS[resolvedType.kind];
  return validator ? validator(defaultValue, resolvedType) : null;
}
