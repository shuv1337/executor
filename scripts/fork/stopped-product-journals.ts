import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript-5";

export const hosted = "private_hosted_migrations";
export const apps = "apps_host_migrations";

export function declarations(table: typeof hosted | typeof apps, text: string) {
  const source = ts.createSourceFile("migrations.ts", text, ts.ScriptTarget.Latest, true);
  assert(
    "parseDiagnostics" in source &&
      Array.isArray(source.parseDiagnostics) &&
      !source.parseDiagnostics.length,
  );
  const records: ts.ObjectLiteralExpression[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const [first, second] = node.arguments;
      if (table === hosted && node.expression.getText(source) === "migrateProductSteps") {
        assert(first && ts.isStringLiteral(first) && first.text === table);
        assert(second && ts.isObjectLiteralExpression(second) && node.arguments.length === 2);
        records.push(second);
      }
      if (
        table === apps &&
        ts.isCallExpression(node.expression) &&
        node.expression.expression.getText(source) === "Migrator.make"
      ) {
        assert(first && ts.isObjectLiteralExpression(first) && node.arguments.length === 1);
        const [name, loader] = first.properties;
        assert(first.properties.length === 2 && name && loader);
        assert(ts.isPropertyAssignment(name) && name.name.getText(source) === "table");
        assert(ts.isStringLiteral(name.initializer) && name.initializer.text === table);
        assert(ts.isPropertyAssignment(loader) && loader.name.getText(source) === "loader");
        const call = loader.initializer;
        assert(
          ts.isCallExpression(call) && call.expression.getText(source) === "Migrator.fromRecord",
        );
        const [steps] = call.arguments;
        assert(steps && ts.isObjectLiteralExpression(steps) && call.arguments.length === 1);
        records.push(steps);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const [steps] = records;
  assert(records.length === 1 && steps && steps.properties.length > 0);
  const ids = new Set<number>();
  return steps.properties
    .map((property) => {
      assert(ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name));
      const match = /^([1-9]\d*)_(\w+)$/u.exec(property.name.text);
      assert(match && match[2]);
      const id = Number(match[1]);
      assert(Number.isSafeInteger(id) && !ids.has(id));
      ids.add(id);
      return [id, match[2]] as const;
    })
    .sort(([a], [b]) => a - b);
}

export function expectedJournals() {
  const read = (path: string) => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
  return {
    [hosted]: declarations(hosted, read("apps/hosted/server/src/implementation/migrations.ts")),
    [apps]: declarations(apps, read("packages/apps-host/src/node/storage-migrations.ts")),
  };
}
