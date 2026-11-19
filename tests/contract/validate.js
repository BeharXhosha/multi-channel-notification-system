'use strict';
// Validator i vogël për nëngrupin e JSON Schema që përdorin kontratat tona
// (type, required, properties, enum, pattern, minimum, format uuid/date-time). Pa varësi (ADR-007).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchesType(v, t) {
  const actual = typeOf(v);
  return t === actual || (t === 'number' && actual === 'integer');
}

function validate(schema, value, at = '$') {
  const errors = [];
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${at}: expected ${types.join('|')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} not in [${schema.enum.join(', ')}]`);
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
    if (schema.format === 'uuid' && !UUID.test(value)) errors.push(`${at}: not a uuid`);
    if (schema.format === 'date-time' && (Number.isNaN(Date.parse(value)) || !value.includes('T'))) errors.push(`${at}: not a date-time`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: < ${schema.minimum}`);
  if (typeOf(value) === 'object') {
    for (const k of schema.required || []) {
      if (!(k in value) || value[k] === undefined) errors.push(`${at}.${k}: required`);
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (value[k] !== undefined) errors.push(...validate(sub, value[k], `${at}.${k}`));
    }
  }
  return errors;
}

module.exports = { validate };
