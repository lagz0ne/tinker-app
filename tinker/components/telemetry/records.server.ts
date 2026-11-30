import { z } from "zod/mini";

const nonzeroId = /[1-9a-f]/;
const nonzero = z.refine<string>((id) => nonzeroId.test(id));
const traceHex = z.string().check(z.regex(/^[0-9a-f]{32}$/));
const spanHex = z.string().check(z.regex(/^[0-9a-f]{16}$/));
const nanos = z.string().check(z.regex(/^\d{1,20}$/));
const short = z.string().check(z.maxLength(256));
const long = z.string().check(z.maxLength(2048));

const attribute = z.strictObject({
  key: short,
  value: z.strictObject({ stringValue: long }),
});

export const span = z.strictObject({
  side: z.enum(["server", "browser", "ssr", "worker"]),
  traceId: traceHex.check(nonzero),
  spanId: spanHex.check(nonzero),
  parentSpanId: z.optional(spanHex),
  flags: z.union([z.literal(0), z.literal(1)]),
  name: short,
  kind: z.literal(1),
  startTimeUnixNano: nanos,
  endTimeUnixNano: nanos,
  attributes: z.array(attribute).check(z.maxLength(32)),
  events: z
    .array(
      z.strictObject({
        name: short,
        timeUnixNano: nanos,
        attributes: z.array(attribute).check(z.maxLength(32)),
      }),
    )
    .check(z.maxLength(32)),
  status: z.strictObject({
    code: z.union([z.literal(1), z.literal(2)]),
    message: z.optional(long),
  }),
});

export const logRecord = z.strictObject({
  time: z.int().check(z.nonnegative()),
  level: z.int().check(z.minimum(10), z.maximum(60)),
  msg: long,
  service: z.string().check(z.minLength(1), z.maxLength(128)),
  side: z.enum(["server", "browser", "ssr", "worker"]),
  traceId: z.optional(traceHex),
  spanId: z.optional(spanHex),
  attributes: z.optional(z.record(short, long)),
});

export const telemetryBatch = z
  .strictObject({
    traces: z.array(span).check(z.maxLength(64)),
    logs: z.array(logRecord).check(z.maxLength(64)),
  })
  .check(z.refine((batch) => batch.traces.length + batch.logs.length <= 64));
