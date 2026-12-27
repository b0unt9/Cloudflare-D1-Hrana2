import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIN_AUTH_TOKEN_BYTES } from "../src/auth";
import { HRANA_ERROR_CODES, STATUS_BY_CODE } from "../src/errors";
import { PIPELINE_PATH, VERSION_PATH } from "../src/http";

const DOCUMENTS = ["README.md", "docs/protocol-compatibility.md", "docs/security-and-waf.md"];
const PROTOCOL_GUIDE = "docs/protocol-compatibility.md";
const SECURITY_GUIDE = "docs/security-and-waf.md";

const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", () => "\n");

/** Returns the fenced code blocks of a language in order. */
const codeBlocks = (path: string, language: string) =>
  [...read(path).matchAll(/^ *```(\w+)\n(.*?)^ *```$/gms)]
    .filter((block) => block[1] === language)
    .map((block) => block[2] ?? "");

interface WranglerConfig {
  readonly workers_dev: boolean;
  readonly preview_urls: boolean;
  readonly routes?: { readonly pattern: string }[];
  readonly vars: Record<string, string>;
  readonly d1_databases: { readonly binding: string; readonly database_id?: string }[];
  readonly ratelimits: {
    readonly name: string;
    readonly namespace_id: string;
    readonly simple: { readonly limit: number; readonly period: number };
  }[];
}

const parseJsonc = (text: string) =>
  JSON.parse(
    text.replaceAll(/^\s*\/\/.*$/gm, () => "").replaceAll(/,(?=\s*[}\]])/g, () => ""),
  ) as WranglerConfig;

const config = parseJsonc(read("wrangler.jsonc"));
const example = parseJsonc(read("wrangler.example.jsonc"));

describe(PROTOCOL_GUIDE, () => {
  const rows = [...read(PROTOCOL_GUIDE).matchAll(/^\| `([A-Z_]+)` \| (\d+|-) \| .+ \|$/gm)];

  it("documents exactly the error codes of the server", () => {
    expect(rows.map(([, code]) => code)).toEqual([...HRANA_ERROR_CODES]);
  });

  it("documents the HTTP status of exactly the errors that have one", () => {
    const documented = rows
      .filter(([, , status]) => status !== "-")
      .map(([, code, status]) => [code, Number(status)]);
    expect(Object.fromEntries(documented)).toEqual(STATUS_BY_CODE);
  });

  it("documents every endpoint", () => {
    expect(read(PROTOCOL_GUIDE)).toContain(`| \`GET ${VERSION_PATH}\` |`);
    expect(read(PROTOCOL_GUIDE)).toContain(`| \`POST ${PIPELINE_PATH}\` |`);
  });
});

describe(SECURITY_GUIDE, () => {
  const guide = read(SECURITY_GUIDE);
  const [allowed = "", authorized = ""] = codeBlocks(SECURITY_GUIDE, "txt");

  /** Returns the paths that a firewall expression mentions. */
  const paths = (expression: string) =>
    [...expression.matchAll(/"(\/[^"]*)"/g)].map(([, path]) => path);

  it("allows exactly the requests that the server supports in the first firewall rule", () => {
    expect(paths(allowed)).toEqual([VERSION_PATH, PIPELINE_PATH]);
    expect(allowed).toContain(
      `(http.request.method eq "GET" and http.request.uri.path eq "${VERSION_PATH}")`,
    );
    expect(allowed).toContain(
      `(http.request.method in {"POST" "OPTIONS"} and http.request.uri.path eq "${PIPELINE_PATH}")`,
    );
  });

  it("requires a token only for pipeline requests in the second firewall rule", () => {
    expect(paths(authorized)).toEqual([PIPELINE_PATH]);
    expect(authorized).toContain('http.request.method eq "POST"');
    expect(authorized).toContain('not has_key(http.request.headers, "authorization")');
  });

  it("documents the rate limit and its switch", () => {
    expect(config.ratelimits).toEqual([
      {
        name: "HTTP_IP_RATE_LIMITER",
        namespace_id: "1001",
        simple: { limit: 600, period: 60 },
      },
    ]);
    const [{ name, simple } = { name: "", simple: { limit: 0, period: 0 } }] = config.ratelimits;
    const flag = name.replace("LIMITER", () => "LIMIT_ENABLED");
    expect(config.vars).toEqual({ [flag]: "true" });
    expect(read(".dev.vars.example")).toContain(`${flag}="true"\n`);
    const row = guide.split("\n").find((line) => line.startsWith(`| \`${name}\` |`));
    expect(row).toContain(`| ${simple.limit} per ${simple.period} seconds | \`${flag}\` |`);
    expect(row).toContain(`\`${VERSION_PATH}\` and \`${PIPELINE_PATH}\``);
  });

  it("documents the minimum length of the token", () => {
    expect(guide).toContain(`less than ${MIN_AUTH_TOKEN_BYTES} bytes`);
    const [, token = ""] = /^AUTH_TOKEN="(.*)"$/m.exec(read(".dev.vars.example")) ?? [];
    expect(token.length).toBeGreaterThanOrEqual(MIN_AUTH_TOKEN_BYTES);
  });
});

describe("Wrangler configuration", () => {
  const patterns = [VERSION_PATH, PIPELINE_PATH].map((path) => `db.example.com${path}`);

  it("is only reachable through explicit routes", () => {
    for (const { workers_dev, preview_urls } of [config, example]) {
      expect([workers_dev, preview_urls]).toEqual([false, false]);
    }
    expect(example.routes?.map(({ pattern }) => pattern)).toEqual(patterns);
    for (const path of ["wrangler.jsonc", "README.md", SECURITY_GUIDE]) {
      for (const pattern of patterns) expect(read(path)).toContain(`"pattern": "${pattern}"`);
    }
  });

  it("differs from the example only in the routes and the database ID", () => {
    const { routes: _routes, d1_databases, ...rest } = example;
    const databases = d1_databases.map(({ database_id: _id, ...database }) => database);
    expect({ ...rest, d1_databases: databases }).toEqual(config);
  });
});

it("package.json has no runtime dependencies", () => {
  const manifest = JSON.parse(read("package.json")) as { dependencies?: object };
  expect(manifest.dependencies ?? {}).toEqual({});
});

describe.each(DOCUMENTS)("%s", (path) => {
  const text = read(path);

  it("links only to files and headings that exist", () => {
    for (const [, target = ""] of text.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
      const [file, anchor] = target.split("#");
      const linked = file ? join(dirname(path), file) : path;
      expect(existsSync(linked), target).toBe(true);
      if (anchor === undefined) continue;
      const anchors = [...read(linked).matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) =>
        heading
          .toLowerCase()
          .replaceAll(/[^\w\- ]/g, () => "")
          .replaceAll(" ", () => "-"),
      );
      expect(anchors, target).toContain(anchor);
    }
  });

  it("mentions only package scripts that exist", () => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const known = new Set([...Object.keys(scripts), "install", "wrangler"]);
    for (const [, name = ""] of text.matchAll(/\bpnpm (?:run )?([a-z][\w:-]*)/g)) {
      expect(known).toContain(name);
    }
  });
});

describe("language", () => {
  const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => join("src", path));
  const configs = ["wrangler.jsonc", "wrangler.example.jsonc", ".dev.vars.example"];
  const files = [...sources, ...DOCUMENTS, ...configs];

  const CLICHES = [
    "comprehensive",
    "robust",
    "seamless",
    "seamlessly",
    "leverage",
    "utilize",
    "delve",
    "tapestry",
    "crucial",
    "pivotal",
    "paramount",
    "straightforward",
    "effortlessly",
    "out of the box",
    "under the hood",
    "furthermore",
    "moreover",
    "additionally",
    "it is worth noting that",
    "in order to",
    "ensure that",
  ];

  /** Returns the first match in every file that has one. */
  const findAll = (pattern: RegExp) =>
    files.flatMap((path) => {
      const [match] = pattern.exec(read(path)) ?? [];
      return match === undefined ? [] : [`${path}: ${match}`];
    });

  it("covers all source files", () => {
    expect(sources.length).toBeGreaterThan(20);
  });

  it("uses only Latin letters", () => {
    expect(findAll(/[\p{L}--\p{Script=Latin}]+/v)).toEqual([]);
  });

  it("uses only ASCII punctuation and no emojis", () => {
    // Everything that is neither a letter nor ASCII, such as dashes, curly quotes and emojis.
    expect(findAll(/[^\p{L}\p{ASCII}]/v)).toEqual([]);
  });

  it("contains no filler phrases", () => {
    expect(findAll(new RegExp(`\\b(${CLICHES.join("|")})\\b`, "i"))).toEqual([]);
  });

  it("contains no unfinished work", () => {
    expect(findAll(/\b(TODO|FIXME|XXX)\b/)).toEqual([]);
  });
});
