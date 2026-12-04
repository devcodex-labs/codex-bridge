import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { requestsFormCredential, safeFormDisplayText } from './user-input.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const own = Object.hasOwn;
// The native schema encodes absent optional values as either omitted or null.
const nonNull = (value, key) => own(value, key) && value[key] !== null;
const string = value => typeof value === 'string';
const number = value => typeof value === 'number' && Number.isFinite(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const metadata = ['type', 'title', 'description', 'default'];
const formats = ['email', 'uri', 'date', 'date-time'];
const ajv = new Ajv({ addUsedSchema: false, ownProperties: true });
addFormats(ajv, { formats });

function check(condition) {
  if (!condition) throw new Error('Unsupported elicitation schema');
}

function compile(schema) {
  try { return ajv.compile(schema); }
  finally { ajv.removeSchema(schema); }
}

function enumOptions(schema, titledKeyword) {
  const titled = own(schema, titledKeyword);
  const values = titled ? schema[titledKeyword] : schema.enum;
  check(Array.isArray(values) && values.length > 0);
  const names = schema.enumNames;
  if (nonNull(schema, 'enumNames')) check(Array.isArray(names) && names.length === values.length && names.every(string));
  const options = values.map((value, index) => {
    if (titled) {
      check(keys(value, ['const', 'title']) && string(value.const) && string(value.title));
      return { value: value.const, label: value.title };
    }
    check(string(value));
    return { value, label: names?.[index] ?? value };
  });
  check(new Set(options.map(option => option.value)).size === options.length);
  return options;
}

function bounds(source, target, min, max, valid) {
  for (const key of [min, max]) {
    if (!nonNull(source, key)) continue;
    check(valid(source[key]));
    target[key] = source[key];
  }
  check(!(target[min] > target[max]));
}

export function sensitiveFormField(name, source) {
  const label = [name, source?.title].filter(Boolean).join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
  return /(?:\b(?:pass(?:word|phrase|code)|otp|mfa|verification code|api key|access token|payment credentials?|card number|cvv|cvc)\b|密码|口令|验证码|密钥|令牌|银行卡号)/iu.test(label) ||
    requestsFormCredential(source?.description) || requestsFormCredential(source?.title);
}

export function sensitiveElicitationForm({ message, requestedSchema }) {
  const properties = requestedSchema?.properties;
  return requestsFormCredential(message) || (object(properties) && Object.entries(properties).some(([name, field]) => sensitiveFormField(name, field)));
}

function property(name, source, required) {
  check(object(source) && ['title', 'description'].every(key => !nonNull(source, key) || string(source[key])));
  check(!sensitiveFormField(name, source));
  const schema = { type: source.type };
  let options;
  switch (source.type) {
    case 'string':
      if (own(source, 'enum') || own(source, 'oneOf')) {
        check(keys(source, [...metadata, ...(own(source, 'oneOf') ? ['oneOf'] : ['enum', 'enumNames'])]));
        options = enumOptions(source, 'oneOf');
        schema.enum = options.map(option => option.value);
      } else {
        check(keys(source, [...metadata, 'minLength', 'maxLength', 'format']));
        bounds(source, schema, 'minLength', 'maxLength', count);
        if (nonNull(source, 'format')) {
          check(formats.includes(source.format));
          schema.format = source.format;
        }
      }
      break;
    case 'number':
    case 'integer':
      check(keys(source, [...metadata, 'minimum', 'maximum']));
      bounds(source, schema, 'minimum', 'maximum', number);
      if (source.type === 'integer') {
        // Form content travels through JavaScript JSON on both sides of the proof.
        schema.minimum = Math.max(schema.minimum ?? Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
        schema.maximum = Math.min(schema.maximum ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
        check(schema.minimum <= schema.maximum);
      }
      break;
    case 'boolean':
      check(keys(source, metadata));
      break;
    case 'array': {
      check(keys(source, [...metadata, 'items', 'minItems', 'maxItems']));
      const items = source.items;
      check(keys(items, ['anyOf']) || (keys(items, ['type', 'enum']) && (!own(items, 'type') || items.type === 'string')));
      options = enumOptions(items, 'anyOf');
      schema.items = { type: 'string', enum: options.map(option => option.value) };
      schema.uniqueItems = true;
      bounds(source, schema, 'minItems', 'maxItems', count);
      check((schema.minItems ?? 0) <= options.length);
      break;
    }
    default:
      check(false);
  }
  const { items, uniqueItems, enum: choices, ...constraints } = schema;
  const field = { name, required, title: source.title ?? undefined, description: source.description ?? undefined, ...constraints, options };
  if (nonNull(source, 'default') && compile(schema)(source.default)) field.default = source.default;
  return { field, schema };
}

// Check the request's allowlisted shape before compiling. Only the reconstructed
// schema reaches Ajv, with no references, schema IDs, or remote loading.
export function compileElicitationForm(source) {
  try {
    check(keys(source, ['$schema', 'type', 'properties', 'required', 'additionalProperties']) &&
      source.type === 'object' && object(source.properties) &&
      (!nonNull(source, '$schema') || string(source.$schema)) &&
      (!own(source, 'additionalProperties') || source.additionalProperties === false));
    const required = nonNull(source, 'required') ? source.required : [];
    check(Array.isArray(required) && required.every(name => string(name) && own(source.properties, name)) &&
      new Set(required).size === required.length && !own(source.properties, '__proto__'));
    const fields = [], properties = Object.create(null);
    for (const [name, value] of Object.entries(source.properties)) {
      const { field, schema } = property(name, value, required.includes(name));
      fields.push(field);
      properties[name] = schema;
    }
    const validate = compile({ type: 'object', properties, required, additionalProperties: false });
    return { fields, validate };
  } catch {
    return undefined;
  }
}

export function projectApprovalForm({ fields, serverName, message }, sanitize, optionId) {
  const safe = (value, limit) => safeFormDisplayText(value, limit, sanitize);
  const singleLine = (value, limit) => safe(value, limit) && !/[\r\n\t\u2028\u2029]/u.test(value);
  if (!fields || !singleLine(serverName, 128) || !safe(message, 1024)) return;
  const publicFields = [];
  for (const { default: _default, options, ...field } of fields) {
    if (!singleLine(field.name, 128) ||
        [field.title, field.description].some(value => value != null && value !== '' && !safe(value, 512))) return;
    if (!options) {
      publicFields.push(field);
      continue;
    }
    if (options.some(({ label }) => !singleLine(label, 256)) ||
        new Set(options.map(({ label }) => label.normalize('NFKC').trim())).size !== options.length) return;
    publicFields.push({ ...field, options: options.map(({ label }, index) => ({ label, value: optionId(field.name, index) })) });
  }
  if (Buffer.byteLength(JSON.stringify(publicFields)) > 8192) return;
  return { fields: publicFields, serverName, message };
}

export function decodeApprovalOptions(fields, publicFields, content) {
  if (content === null) return null;
  const nativeContent = { ...content };
  for (const [index, field] of fields.entries()) {
    if (!field.options || !own(content, field.name)) continue;
    const supplied = content[field.name];
    const multiple = field.type === 'array';
    const selections = multiple ? supplied : [supplied];
    if (!Array.isArray(selections) || Array.isArray(supplied) !== multiple ||
        new Set(selections).size !== selections.length) return null;
    const decoded = selections.map(value => {
      const optionIndex = publicFields[index].options.findIndex(option => option.value === value);
      return field.options[optionIndex]?.value;
    });
    if (decoded.includes(undefined)) return null;
    nativeContent[field.name] = multiple ? decoded : decoded[0];
  }
  return nativeContent;
}

export const elicitationFormModes = new Set(['form', 'openai/form', 'openaiForm']);

// Bound and flatten the shape before confirming or passing it to Ajv.
export function validApprovalContent(content) {
  if (content === null) return true;
  return object(content) && Object.entries(content).every(([key, value]) => key !== '__proto__' &&
    (string(value) || number(value) || typeof value === 'boolean' || (Array.isArray(value) && value.every(string)))) &&
    Buffer.byteLength(JSON.stringify(content)) <= 8192;
}

export function nativeCardKind({ method, params }) {
  switch (method) {
    case 'item/tool/requestUserInput': return 'question';
    case 'mcpServer/elicitation/request':
      if (elicitationFormModes.has(params?.mode)) return 'approval';
      if (params?.mode === 'url') return 'url';
      return undefined;
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
    case 'item/permissions/requestApproval': return 'approval';
    default: return undefined;
  }
}
