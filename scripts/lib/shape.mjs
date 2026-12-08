// JSON shape snapshots: record structure, not values, then compare two shapes.
// A removed key or a changed type is a breaking contract change.

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function mergeShapes(left, right) {
  if (!left) return right;
  if (!right) return left;
  if (left.type === "null" && right.type !== "null") return { ...right, nullable: true };
  if (right.type === "null" && left.type !== "null") return { ...left, nullable: true };
  if (left.type !== right.type) {
    const types = new Set([...(left.types ?? [left.type]), ...(right.types ?? [right.type])]);
    return { type: "union", types: [...types].sort() };
  }
  if (left.type === "object") {
    const keys = {};
    for (const key of new Set([...Object.keys(left.keys ?? {}), ...Object.keys(right.keys ?? {})])) {
      keys[key] = mergeShapes(left.keys?.[key], right.keys?.[key]);
    }
    return { type: "object", keys };
  }
  if (left.type === "array") {
    return { type: "array", items: mergeShapes(left.items, right.items) };
  }
  return { ...left, ...(right.nullable ? { nullable: true } : {}) };
}

export { mergeShapes };

export function shapeOf(value) {
  const type = typeOf(value);
  if (type === "null") return { type: "null" };
  if (type === "array") {
    let items = null;
    for (const item of value) items = mergeShapes(items, shapeOf(item));
    return { type: "array", items: items ?? { type: "unknown" } };
  }
  if (type === "object") {
    const keys = {};
    for (const key of Object.keys(value).sort()) keys[key] = shapeOf(value[key]);
    return { type: "object", keys };
  }
  return { type };
}

/** Merge several responses: a field that is null in any sample becomes nullable. */
export function shapeOfMany(values) {
  let shape = null;
  for (const value of values) shape = mergeShapes(shape, shapeOf(value));
  return shape ?? { type: "unknown" };
}

function walk(before, after, path, changes) {
  if (!before || !after) return;
  if (before.type !== after.type) {
    changes.push({ path, kind: "type", before: before.type, after: after.type });
    return;
  }
  if (before.type === "object") {
    for (const key of Object.keys(before.keys ?? {})) {
      if (!(key in (after.keys ?? {}))) {
        changes.push({ path: `${path}.${key}`, kind: "removed", before: before.keys[key].type });
        continue;
      }
      walk(before.keys[key], after.keys[key], `${path}.${key}`, changes);
    }
    for (const key of Object.keys(after.keys ?? {})) {
      if (!(key in (before.keys ?? {}))) {
        changes.push({ path: `${path}.${key}`, kind: "added", after: after.keys[key].type });
      }
    }
    return;
  }
  if (before.type === "array") {
    walk(before.items, after.items, `${path}[]`, changes);
    return;
  }
  if (Boolean(before.nullable) !== Boolean(after.nullable)) {
    changes.push({
      path,
      kind: before.nullable ? "nullable-removed" : "nullable-added",
      before: Boolean(before.nullable),
      after: Boolean(after.nullable),
    });
  }
}

/** Compare two snapshots and return every structural change. */
export function compareShapes(before, after) {
  const changes = [];
  for (const name of Object.keys(before.shapes ?? {})) {
    if (!(name in (after.shapes ?? {}))) {
      changes.push({ path: name, kind: "endpoint-removed" });
      continue;
    }
    walk(before.shapes[name], after.shapes[name], name, changes);
  }
  return changes;
}

/** A change breaks a consumer when a field disappears or its type changes. */
export function isBreaking(change) {
  return (
    change.kind === "removed" ||
    change.kind === "type" ||
    change.kind === "nullable-added" ||
    change.kind === "endpoint-removed"
  );
}
