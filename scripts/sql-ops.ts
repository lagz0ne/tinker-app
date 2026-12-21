// Reylo generator (`bun run db:generate`): one capsule per queries folder, one operation per
// .sql file in it. Reylo hands each query's params, its tables and what it does to them.
import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { defineGenerator } from "reylo/generator";

/** The zod check of a param, from the column kind Reylo read from the dev database. */
const zodOf = (kind: string) =>
  ({ integer: "z.int()", string: "z.string()", boolean: "z.boolean()" })[kind] ?? "z.number()";

const camel = (stem: string) => stem.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

/** A statement only this dialect runs: the start check calls it on each slot's client. */
const probes: Record<string, string> = {
  sqlite: "select sqlite_version() as version\n",
  postgres: "select version() as version\n",
};

await defineGenerator(({ dialect, queries }) => {
  const kind = dialect.name === "postgres" ? "Postgres" : "Sqlite";
  const probeSql = probes[dialect.name];
  if (!probeSql) throw new Error(`sql-ops: no driver capsule takes ${dialect.name}`);

  const folders = Map.groupBy(
    queries.filter((query) => !basename(query.file).startsWith("_")),
    (query) => dirname(query.file),
  );

  const files = [...folders].map(([folder, entries]) => {
    const feature = basename(dirname(folder));
    const label = `${feature}.sql`;
    writeFileSync(join(folder, "_dialect.sql"), probeSql);

    const ops = entries.map((query) => {
      const stem = basename(query.file, ".sql");
      const tables = Object.values(query.descriptor.capabilities?.tables ?? {});
      const dep = tables.includes("write") ? "tx" : "db";
      const params = query.descriptor.params ?? [];
      const shape = params.map((param) => `${param.name}: ${zodOf(param.type.kind)}`).join(", ");

      return [
        `/** ${query.file}${dep === "tx" ? ", in the call's transaction" : ", on the shared reader"}. */`,
        `const ${camel(stem)} = operation({`,
        `  label: "${label}.${stem}",`,
        ...(params.length ? [`  input: z.object({ ${shape} }),`] : []),
        `  depends: { ${dep} },`,
        params.length
          ? `  run: async ({ ${dep} }, { input }) => ${camel(stem)}Sql.run(${dep}.client, input),`
          : `  run: async ({ ${dep} }) => ${camel(stem)}Sql.run(${dep}.client),`,
        `});`,
      ].join("\n");
    });
    const names = entries.map((query) => camel(basename(query.file, ".sql")));

    const out = join(folder, "index.gen.server.ts");
    writeFileSync(
      out,
      [
        `// Written by scripts/sql-ops.ts from ${folder}: change the .sql files, then run`,
        `// \`bun run db:generate\`.`,
        `import { capsule, operation, tag } from "@tinkered/core";`,
        `import type { Resource } from "@tinkered/core";`,
        `import { z } from "zod/mini";`,
        ``,
        `import type { Errors } from "~/components/errors";`,
        `import type { ${kind} } from "~/components/sql";`,
        ``,
        `import dialectSql from "./_dialect.sql";`,
        ...entries.map(
          (query) =>
            `import ${camel(basename(query.file, ".sql"))}Sql from "./${basename(query.file)}";`,
        ),
        ``,
        `/** A ${dialect.name} driver's shared reader, such as \`bunSqlite.db\`. */`,
        `const db = tag<Resource.Handle<Promise<${kind}>>>({ label: "${label}.db" });`,
        ``,
        `/** A ${dialect.name} driver's session transaction, such as \`bunSqlite.tx\`. */`,
        `const tx = tag<Resource.Handle<Promise<${kind}>>>({ label: "${label}.tx" });`,
        ``,
        ops.join("\n\n"),
        ``,
        `/**`,
        ` * Start's check that each slot holds a ${dialect.name} driver: the dialect it says, then a`,
        ` * statement only ${dialect.name} runs. Reylo runs a query on any client it is given, so a`,
        ` * driver that says the wrong dialect fails here, before the app serves.`,
        ` */`,
        `const probe = operation({`,
        `  label: "${label}.probe",`,
        `  depends: { db, tx },`,
        `  run: async ({ db, tx }, { raise: coreRaise }) => {`,
        `    const raise: Errors.Raise = coreRaise;`,
        `    const expected = "${dialect.name}";`,
        ``,
        `    for (const [slot, side] of [["db", db], ["tx", tx]] as const) {`,
        `      if (side.dialect !== expected) {`,
        `        return raise("DriverDialect", { capsule: "${label}", slot, expected, found: side.dialect });`,
        `      }`,
        ``,
        `      // Another engine refuses the statement with its own error, which .try() does not read.`,
        `      const found = await dialectSql.run(side.client).then(`,
        `        () => expected,`,
        `        (error: Error) => error.message,`,
        `      );`,
        `      if (found !== expected) {`,
        `        return raise("DriverDialect", { capsule: "${label}", slot, expected, found });`,
        `      }`,
        `    }`,
        `  },`,
        `});`,
        ``,
        `/** The queries of ${folder}: \`${feature}Sql({ db: driver.db, tx: driver.tx })\`. */`,
        `export const ${feature}Sql = capsule({`,
        `  label: "${label}",`,
        `  config: { db: db.required, tx: tx.required },`,
        `  exports: { ${names.join(", ")} },`,
        `  hooks: {`,
        `    async start({ next, run }) {`,
        `      const own = { signal: new AbortController().signal };`,
        `      await run(probe, own, { role: "setup", explain: "Checks each slot holds a ${dialect.name} driver" });`,
        `      await next();`,
        `    },`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    return out;
  });

  return { files };
});
