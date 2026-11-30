import { operation, resource } from "@tinkered/core";
import { z } from "zod/mini";

import { abortReasons } from "~/components/errors";
import type { Errors } from "~/components/errors";
import { backendStop, requestStop } from "~/components/requests";

import { httpBackend } from "./backend";

const requestShape = z
  .strictObject({
    url: z.url({ protocol: /^https?$/ }),
    method: z.string().check(z.regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/), z.toUpperCase()),
    headers: z.optional(z.record(z.string(), z.string())),
    body: z.optional(z.string()),
  })
  .brand<"HttpRequest">();

const nameShape = z.string();
const codeShape = z.union([z.string(), z.number()]);

/** Caught native errors are not operation input; each failure field is checked on its own. */
const failureShape = z.object({
  name: z.optional(z.unknown()),
  code: z.optional(z.unknown()),
  cause: z.optional(z.unknown()),
});

/** Closing this session or an ancestor ends HTTP waits before graceful work drains.
 * Stop tags also end waits without closing a layer; caller cancellation keeps Core's result. */
export const http = resource({
  label: "http",
  target: "session",
  depends: {
    send: httpBackend,
    backendStop: backendStop.optional,
    requestStop: requestStop.optional,
  },
  factory: ({ send, backendStop, requestStop }, { closing, defer }) => {
    const stop = new AbortController();
    defer(() => stop.abort(abortReasons.closed));
    return {
      async send(url: string, init: RequestInit & { signal: AbortSignal }) {
        const signal = AbortSignal.any([
          init.signal,
          closing,
          stop.signal,
          ...(backendStop.present ? [backendStop.value] : []),
          ...(requestStop.present ? [requestStop.value] : []),
        ]);
        signal.throwIfAborted();
        const response = await send(url, { ...init, signal });
        return {
          status: response.status,
          headers: Object.fromEntries(
            Array.from(response.headers, ([name, value]): [string, string[]] => [
              name,
              name === "set-cookie" ? response.headers.getSetCookie() : [value],
            ]),
          ),
          body: await response.text(),
        };
      },
    };
  },
});

/** HTTP statuses are results; only sending or reading failures raise HttpRequestFailed. */
export const httpRequest = operation({
  label: "http.request",
  input: requestShape,
  depends: { http },
  run: ({ http }, { input, obs, signal, raise: coreRaise }) => {
    const raise: Errors.Raise = coreRaise;

    const { url, method, headers, body } = input;
    const path = new URL(url).pathname;
    return obs.child(`http ${method} ${path}`, async (span) => {
      if (span) {
        span.attributes["http.request.method"] = method;
        span.attributes["url.path"] = path;
      }
      try {
        const response = await http.send(url, { method, headers, body, signal: signal });
        if (span) span.attributes["http.response.status_code"] = response.status;
        return response;
      } catch (cause) {
        signal.throwIfAborted();
        const failure = failureShape.safeParse(cause);
        if (!failure.success) {
          return raise("HttpRequestFailed", {
            method,
            path,
          });
        }

        const nested = failureShape.safeParse(failure.data.cause);
        const details = nested.success ? nested.data : failure.data;
        const name = z.catch(z.optional(nameShape), undefined);
        const code = z.catch(z.optional(codeShape), undefined);

        return raise("HttpRequestFailed", {
          method,
          path,
          cause: {
            name: name.parse(details.name) ?? name.parse(failure.data.name),
            code: code.parse(details.code) ?? code.parse(failure.data.code),
          },
        });
      }
    });
  },
});
