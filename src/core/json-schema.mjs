function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
}

function pointerValue(document, reference, at) {
  if (!reference.startsWith('#/')) throw new Error(`${at}: only local JSON Schema references are supported`);
  return reference.slice(2).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce((value, key) => {
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
        throw new Error(`${at}: unresolved schema reference ${reference}`);
      }
      return value[key];
    }, document);
}

function validDateTime(value) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

export function validateJsonSchema(value, schema, at = '$', document = schema) {
  const fail = message => { throw new Error(`${at}: ${message}`); };
  if (schema === true || schema === undefined) return value;
  if (schema === false) fail('value is not allowed');
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) fail('invalid schema');

  if (schema.$ref) validateJsonSchema(value, pointerValue(document, schema.$ref, at), at, document);
  if (Object.hasOwn(schema, 'const') && !Object.is(value, schema.const)) fail('invalid constant');
  if (schema.enum && !schema.enum.some(candidate => Object.is(value, candidate))) fail('invalid enum');

  if (schema.type) {
    const accepted = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const matches = accepted.includes(actual) || (actual === 'integer' && accepted.includes('number'));
    if (!matches) fail(`invalid type, expected ${accepted.join(' or ')}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) fail('too short');
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) fail('too long');
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail('invalid pattern');
    if (schema.format === 'date-time' && !validDateTime(value)) fail('invalid date-time');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail('below minimum');
    if (schema.maximum !== undefined && value > schema.maximum) fail('above maximum');
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) fail('not above exclusive minimum');
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) fail('not below exclusive maximum');
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail('too few items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail('too many items');
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(stableValue(item)))).size !== value.length) fail('duplicate items');
    if (schema.items) value.forEach((item, index) => validateJsonSchema(item, schema.items, `${at}[${index}]`, document));
    if (schema.contains && !value.some((item, index) => {
      try { validateJsonSchema(item, schema.contains, `${at}[${index}]`, document); return true; } catch { return false; }
    })) fail('no item matches contains');
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) fail(`missing ${key}`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        validateJsonSchema(item, schema.properties[key], `${at}.${key}`, document);
      } else if (schema.additionalProperties === false) {
        fail(`unexpected ${key}`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateJsonSchema(item, schema.additionalProperties, `${at}.${key}`, document);
      }
    }
  }

  for (const branch of schema.allOf || []) validateJsonSchema(value, branch, at, document);
  if (schema.anyOf && !schema.anyOf.some(branch => {
    try { validateJsonSchema(value, branch, at, document); return true; } catch { return false; }
  })) fail('does not match any allowed schema');
  if (schema.oneOf) {
    const matches = schema.oneOf.filter(branch => {
      try { validateJsonSchema(value, branch, at, document); return true; } catch { return false; }
    }).length;
    if (matches !== 1) fail('must match exactly one allowed schema');
  }
  if (schema.not) {
    let forbidden = true;
    try { validateJsonSchema(value, schema.not, at, document); } catch { forbidden = false; }
    if (forbidden) fail('matches a forbidden schema');
  }
  if (schema.if) {
    let conditionMatches = true;
    try { validateJsonSchema(value, schema.if, at, document); } catch { conditionMatches = false; }
    if (conditionMatches && schema.then) validateJsonSchema(value, schema.then, at, document);
    if (!conditionMatches && schema.else) validateJsonSchema(value, schema.else, at, document);
  }
  return value;
}
