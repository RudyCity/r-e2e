// Minimal OpenAPI shape validator. It checks the recorded response shape
// against the schema type, required fields, properties, items, and nullability.
// It does not validate values, formats, ranges, or enums.

function resolvePointer(spec, pointer) {
  if (!pointer.startsWith("#/")) return null;
  let cursor = spec;
  for (const part of pointer.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    cursor = cursor?.[key];
    if (cursor === undefined) return null;
  }
  return cursor;
}

export function deref(spec, schema) {
  let current = schema;
  for (let depth = 0; depth < 20 && current && typeof current === "object" && current.$ref; depth += 1) {
    current = resolvePointer(spec, current.$ref);
  }
  return current;
}

function typeMatches(schemaType, shape) {
  if (schemaType === "integer") return shape.type === "number";
  if (schemaType === "number") return shape.type === "number";
  return shape.type === schemaType || shape.type === "union";
}

export function validateShape(spec, rawSchema, shape, path = "response", errors = []) {
  const schema = deref(spec, rawSchema);
  if (!schema || !shape) return errors;

  if (schema.oneOf || schema.anyOf) {
    const options = schema.oneOf ?? schema.anyOf;
    const attempts = options.map((option) => {
      const nested = [];
      validateShape(spec, option, shape, path, nested);
      return nested;
    });
    if (!attempts.some((nested) => nested.length === 0)) {
      errors.push({ path, kind: "oneOf", message: "shape does not match any allowed schema" });
    }
    return errors;
  }

  if (schema.allOf) {
    for (const part of schema.allOf) validateShape(spec, part, shape, path, errors);
  }

  const nullable = schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes("null"));
  if (shape.nullable && !nullable) {
    errors.push({ path, kind: "nullable", message: "shape allows null but the schema does not" });
  }

  const type = Array.isArray(schema.type) ? schema.type.find((entry) => entry !== "null") : schema.type;
  if (type && shape.type !== "union" && !typeMatches(type, shape)) {
    errors.push({ path, kind: "type", message: `expected ${type}, found ${shape.type}` });
    return errors;
  }

  if (type === "object" && shape.type === "object") {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!(required in (shape.keys ?? {}))) {
        errors.push({ path: `${path}.${required}`, kind: "required", message: "required field is missing" });
      }
    }
    for (const [key, child] of Object.entries(shape.keys ?? {})) {
      if (properties[key]) validateShape(spec, properties[key], child, `${path}.${key}`, errors);
      else if (schema.additionalProperties === false) {
        errors.push({ path: `${path}.${key}`, kind: "extra", message: "field is not allowed by the schema" });
      }
    }
  }

  if (type === "array" && shape.type === "array" && schema.items) {
    validateShape(spec, schema.items, shape.items, `${path}[]`, errors);
  }

  return errors;
}

function findPathItem(spec, path) {
  const exact = spec.paths?.[path];
  if (exact) return exact;
  for (const [template, item] of Object.entries(spec.paths ?? {})) {
    const pattern = new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    if (pattern.test(path)) return item;
  }
  return null;
}

export function operationSchema(spec, path, method, status = "200") {
  const item = findPathItem(spec, path);
  if (!item) return { error: `path not found in spec: ${path}` };
  const operation = item[String(method).toLowerCase()];
  if (!operation) return { error: `method not found for ${path}: ${method}` };
  const response = operation.responses?.[String(status)] ?? operation.responses?.default;
  if (!response) return { error: `response not found for ${path} ${method} ${status}` };
  const content = response.content?.["application/json"]?.schema ?? response.content?.["*/*"]?.schema;
  const schema = content ?? response.schema ?? response;
  return { schema };
}
