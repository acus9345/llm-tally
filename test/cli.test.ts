import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { type CliIO, main } from "../dist/run.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "llm-tally-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[], stdin?: string) {
  let out = "";
  let err = "";
  const io: CliIO = {
    stdout: (t) => {
      out += `${t}\n`;
    },
    stderr: (t) => {
      err += `${t}\n`;
    },
    readStdin: async () => stdin,
  };
  const code = await main(args, io);
  return { code, out, err };
}

describe("cli", () => {
  test("--help and --version", async () => {
    const help = await cli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /Usage:/);
    assert.match(help.out, /--output-tokens/);
    const version = await cli(["-v"]);
    assert.match(version.out.trim(), /^\d+\.\d+\.\d+$/);
  });

  test("prices text against the default models", async () => {
    const r = await cli(["Write a haiku about autumn", "-o", "50"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /MODEL\s+PROVIDER/);
    assert.match(r.out, /claude-opus-5-5/);
    assert.match(r.out, /gpt-6\.1-sol/);
  });

  test("joins unquoted words into one prompt", async () => {
    const quoted = await cli(["hello big world", "--json", "-m", "gpt-5.5"]);
    const split = await cli(["hello", "big", "world", "--json", "-m", "gpt-5.5"]);
    assert.deepEqual(JSON.parse(quoted.out), JSON.parse(split.out));
  });

  test("repeated and comma-separated --model, k suffix, JSON output", async () => {
    const r = await cli(["hi", "-m", "gpt-5.5,claude-sonnet-5-5", "--model", "gemini-4-argon", "-o", "2k", "--json"]);
    assert.equal(r.code, 0);
    const data = JSON.parse(r.out) as { model: string; outputTokens: number }[];
    assert.equal(data.length, 3);
    assert.ok(data.every((d) => d.outputTokens === 2000));
  });

  test("reads piped stdin, and treats empty stdin as no input", async () => {
    const r = await cli(["-m", "gpt-5.5", "--json"], "some piped text");
    assert.equal(JSON.parse(r.out)[0].inputTokens > 0, true);
    const empty = await cli(["-m", "gpt-5.5"], "  \n");
    assert.equal(empty.code, 2);
    assert.match(empty.err, /No input/);
  });

  test("reads UTF-8 BOM and UTF-16 files like Windows tools write", async () => {
    const text = "Hello from Windows\r\nSecond line";
    const utf8 = join(dir, "bom.txt");
    const utf16 = join(dir, "utf16.txt");
    const utf16beOdd = join(dir, "utf16be-odd.txt");
    writeFileSync(utf8, `﻿${text}`, "utf8");
    writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
    const be = Buffer.from("hi", "utf16le");
    be.swap16();
    writeFileSync(utf16beOdd, Buffer.concat([Buffer.from([0xfe, 0xff]), be, Buffer.from([0x00])]));
    const plain = await cli([text, "-m", "gpt-5.5", "--json"]);
    for (const file of [utf8, utf16]) {
      const r = await cli(["-f", file, "-m", "gpt-5.5", "--json"]);
      assert.equal(r.code, 0, r.err);
      assert.equal(JSON.parse(r.out)[0].inputTokens, JSON.parse(plain.out)[0].inputTokens);
    }
    const oddRes = await cli(["-f", utf16beOdd, "-m", "gpt-5.5", "--json"]);
    assert.equal(oddRes.code, 0, oddRes.err);
    assert.equal(JSON.parse(oddRes.out)[0].inputTokens, 1);
  });

  test("--list, with and without a provider", async () => {
    const all = await cli(["--list"]);
    assert.match(all.out, /gpt-5\.5/);
    assert.match(all.out, /gemini-2\.5-pro/);
    const one = await cli(["--list", "anthropic"]);
    assert.doesNotMatch(one.out, /gpt-5\.5/);
    const bad = await cli(["--list", "nobody"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /Try a provider \(openai, anthropic, google, xai, deepseek, mistral, alibaba, .*ai21\)/);
    const qwen = await cli(["--list", "qwen"]);
    assert.match(qwen.out, /qwen3\.8-max/);
    const search = await cli(["--list", "sonnet"]);
    assert.match(search.out, /claude-sonnet-5-5\s.*sonnet, claude-sonnet/);
    assert.doesNotMatch(search.out, /opus/);
    const uiList = await cli(["--list", "ui"]);
    assert.equal(uiList.code, 0);
    assert.match(uiList.out, /grok-build-0\.1/);
  });

  test("short names, provider prefixes and new providers", async () => {
    const r = await cli(["hi", "-m", "sonnet,grok,mistral-large-latest,deepseek/deepseek-flash", "--json"]);
    assert.equal(r.code, 0, r.err);
    const models = (JSON.parse(r.out) as { model: string }[]).map((x) => x.model).sort();
    assert.deepEqual(models, ["claude-sonnet-5-5", "deepseek-flash", "grok-4.7", "mistral-large"]);
  });

  test("model lists may be separated by spaces (PowerShell turns a,b into 'a b')", async () => {
    const r = await cli(["hi", "-m", "kimi glm qwen3.8-max", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual((JSON.parse(r.out) as { model: string }[]).map((x) => x.model).sort(), [
      "glm-5.3",
      "kimi-k3",
      "qwen3.8-max",
    ]);
  });

  test("--provider and --all compare whole providers", async () => {
    const xai = await cli(["hi", "-p", "xai", "--json"]);
    const data = JSON.parse(xai.out) as { provider: string }[];
    assert.ok(data.length >= 5 && data.every((d) => d.provider === "xai"));
    const two = JSON.parse((await cli(["hi", "-p", "deepseek,mistral", "--json"])).out) as { provider: string }[];
    assert.deepEqual(new Set(two.map((d) => d.provider)), new Set(["deepseek", "mistral"]));
    const all = JSON.parse((await cli(["hi", "--all", "--json"])).out) as unknown[];
    assert.ok(all.length > 70);
  });

  test("--requests multiplies the cost and names the cheapest model", async () => {
    const r = await cli(["Hello there", "-m", "gpt-5.5,gpt-6-luna", "-o", "100", "-n", "10k"]);
    assert.match(r.out, /x 10,000 REQUESTS/);
    assert.match(r.out, /Cheapest: gpt-6-luna/);
    const json = JSON.parse((await cli(["Hello", "-m", "gpt-5.5", "-n", "3", "--json"])).out) as {
      totalCost: number;
      totalForRequests: number;
    }[];
    assert.ok(Math.abs(json[0].totalForRequests - json[0].totalCost * 3) < 1e-12);
  });

  test("--effort adds thinking tokens to reasoning models only", async () => {
    const r = await cli(["hi", "-m", "sonnet,gpt-4.1", "-o", "500", "-e", "medium", "--json"]);
    assert.equal(r.code, 0, r.err);
    const data = JSON.parse(r.out) as { model: string; outputTokens: number; reasoningTokens: number }[];
    const sonnet = data.find((d) => d.model === "claude-sonnet-5-5");
    const gpt41 = data.find((d) => d.model === "gpt-4.1");
    assert.deepEqual([sonnet?.outputTokens, sonnet?.reasoningTokens], [4500, 4000]);
    assert.deepEqual([gpt41?.outputTokens, gpt41?.reasoningTokens], [500, 0]);
    const table = await cli(["hi", "-m", "sonnet,gpt-4.1", "-o", "500", "-e", "medium"]);
    assert.match(table.out, /4,500/);
    assert.match(table.out, /thinking tokens on models that reason/);
    const onlyReasoning = await cli(["hi", "-m", "sonnet,opus", "-o", "500", "-e", "medium"]);
    assert.match(onlyReasoning.out, /thinking tokens on models that reason/);
    const onlyNonReasoning = await cli(["hi", "-m", "gpt-4.1,gpt-4o", "-o", "500", "-e", "medium"]);
    assert.doesNotMatch(onlyNonReasoning.out, /thinking tokens on models that reason/);
  });

  test("--requests JSON rounds totalForRequests cleanly", async () => {
    const r = await cli(["Hello world!!", "-m", "gpt-5.5", "-o", "1000", "-n", "3", "--json"]);
    assert.equal(r.code, 0, r.err);
    const [row] = JSON.parse(r.out) as { totalCost: number; totalForRequests: number }[];
    assert.equal(row.totalForRequests, Math.round(row.totalCost * 3 * 1e12) / 1e12);
    assert.ok(!String(row.totalForRequests).includes("000000"));
  });

  test("hints at -o when no reply length is given", async () => {
    assert.match((await cli(["Hello"])).out, /Tip: add -o/);
    assert.doesNotMatch((await cli(["Hello", "-o", "10"])).out, /Tip: add -o/);
  });

  test("user mistakes give one clear line, not a stack trace", async () => {
    const cases: [string[], RegExp, number][] = [
      [[], /No input\.\n.*llm-tally "your prompt text"/s, 2],
      [["hi", "--bogus"], /Unknown option '--bogus'/, 2],
      [["hi", "-o", "lots"], /--output-tokens must be a number/, 2],
      [["hi", "-n", "0"], /--requests must be at least 1/, 2],
      [["hi", "-e", "extreme"], /--effort must be one of none, low, medium, high, max/, 2],
      [["hi", "-e", "constructor"], /--effort must be one of none, low, medium, high, max/, 2],
      [["hi", "-e", "__proto__"], /--effort must be one of none, low, medium, high, max/, 2],
      [["hi", "-m", ""], /--model requires at least one model ID/, 2],
      [["hi", "-p", " , "], /--provider requires at least one provider name/, 2],
      [["hi", "-o", "9".repeat(400)], /--output-tokens is too large/, 2],
      [["hi", "-p", "nobody"], /Unknown provider "nobody"/, 1],
      [["hi", "-m", "gpt-55"], /Unknown model "gpt-55"/, 1],
      [["-f", join(dir, "missing.txt")], /File not found/, 2],
      [["-f", dir], /is a folder/, 2],
      [["text", "-f", join(dir, "x.txt")], /either as text or with --file/, 2],
    ];
    for (const [args, pattern, code] of cases) {
      const r = await cli(args);
      assert.equal(r.code, code, args.join(" "));
      assert.match(r.err, pattern);
      assert.match(r.err, /llm-tally --help/);
      assert.doesNotMatch(r.err, /\n\s+at /);
    }
  });

  test("ui --no-open prints the bundled web page, which inlines the library", async () => {
    const r = await cli(["ui", "--no-open"]);
    assert.equal(r.code, 0, r.err);
    const page = r.out.trim();
    assert.match(page, /ui\.html$/);
    const html = readFileSync(page, "utf8");
    assert.match(html, /<title>llm-tally/);
    assert.match(html, /LlmTally/);
    assert.doesNotMatch(html, /__LLM_TALLY_BUNDLE__|__VERSION__/);
    assert.doesNotMatch(html, /<script[^>]+src=/); // fully self-contained, works from file://
    const priced = await cli(["ui", "-m", "gpt-5.5", "--json"]);
    assert.equal(priced.code, 0, priced.err);
    assert.equal(JSON.parse(priced.out)[0].model, "gpt-5.5");
  });

  test("web calculator handles non-popular providers, empty selection, BOM/UTF-16 files, and bad localStorage", async () => {
    const page = (await cli(["ui", "--no-open"])).out.trim();
    const html = readFileSync(page, "utf8");
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 2);

    type MockEl = {
      id: string;
      tagName: string;
      type: string;
      className: string;
      textContent: string;
      value: string;
      title: string;
      colSpan: number;
      style: Record<string, string>;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      children: MockEl[];
      listeners: Record<string, ((e: unknown) => void)[]>;
      classList: { add: () => void; remove: () => void };
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | undefined;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
      dispatch: (ev: string, eventObj?: Record<string, unknown>) => void;
      append: (...nodes: (MockEl | string)[]) => void;
      focus: () => void;
    };
    const makeEl = (tagName: string, id = "", dataset: Record<string, string> = {}): MockEl => {
      let text = "";
      const el: MockEl = {
        id,
        tagName,
        type: "",
        className: "",
        get textContent() {
          return text;
        },
        set textContent(v: string) {
          text = String(v);
          this.children = [];
        },
        value: "",
        title: "",
        colSpan: 1,
        style: {},
        dataset,
        attrs: {},
        children: [],
        listeners: {},
        classList: { add() {}, remove() {} },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        getAttribute(k) {
          return this.attrs[k];
        },
        addEventListener(ev, fn) {
          const list = this.listeners[ev] ?? [];
          list.push(fn);
          this.listeners[ev] = list;
        },
        dispatch(ev, eventObj = {}) {
          for (const fn of this.listeners[ev] ?? []) fn({ target: this, preventDefault() {}, ...eventObj });
        },
        append(...nodes) {
          for (const n of nodes) {
            if (typeof n === "string") text += n;
            else this.children.push(n);
          }
        },
        focus() {},
      };
      return el;
    };

    const byId = new Map<string, MockEl>();
    const getEl = (id: string): MockEl => {
      const found = byId.get(id);
      assert.ok(found, id);
      return found;
    };
    const reg = (id: string, tag = "div", value = "") => {
      const el = makeEl(tag, id);
      el.value = value;
      byId.set(id, el);
      return el;
    };
    reg("model-count", "span");
    reg("provider-count", "span");
    reg("asof", "span");
    reg("prompt", "textarea", "Summarize this prompt.");
    reg("token-hint", "span");
    const fileInput = reg("file", "input");
    reg("clear", "button");
    const effortEl = reg("effort", "div");
    for (const v of ["none", "low", "medium", "high", "max"]) effortEl.append(makeEl("button", "", { v }));
    reg("effort-hint", "div");
    const reqPresets = reg("req-presets", "div");
    for (const v of ["1", "1000", "10000", "1000000"]) reqPresets.append(makeEl("button", "", { v }));
    reg("requests", "input", "1");
    reg("all-providers", "button");
    reg("providers", "div");
    reg("answer", "input", "500");
    reg("cache", "input", "0");
    reg("cache-v", "span");
    reg("summary", "div");
    reg("search", "input", "");
    reg("th-cost", "th");
    const rows = reg("rows", "tbody");
    const showAllBtn = reg("show-all", "button");

    const storage = new Map<string, string>([
      ["llm-tally:effort", JSON.stringify("constructor")],
      ["llm-tally:providers2", JSON.stringify(["perplexity", "bogus-provider"])],
    ]);
    const timers: (() => void)[] = [];
    const flushTimers = () => {
      while (timers.length > 0) timers.shift()?.();
    };
    const ctx: Record<string, unknown> = {
      TextDecoder,
      Uint8Array,
      Set,
      Map,
      Array,
      Number,
      Math,
      JSON,
      Boolean,
      String,
      Object,
      setTimeout: (fn: () => void) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimeout: () => {},
      alert: () => {},
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
      },
      document: {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => makeEl(tag),
      },
    };
    ctx.window = ctx;
    runInNewContext(scripts[0], ctx);
    runInNewContext(scripts[1], ctx);

    // Selecting only Perplexity (not in DEFAULT_COMPARE_MODELS) must show Perplexity models, not "Pick at least one provider."
    assert.equal(rows.children.length, 3);
    assert.doesNotMatch(rows.children[0].children[0].textContent, /Pick at least one provider/);
    assert.equal(showAllBtn.style.display, "none");
    // Prototype effort in localStorage must fall back to "medium" (not NaN)
    assert.match(getEl("effort-hint").textContent, /4,000 thinking tokens/);

    // Clicking "Select all" enables all 14 providers (bogus-provider was filtered out, so initial toggle said "Select all")
    const allProvidersBtn = getEl("all-providers");
    assert.equal(allProvidersBtn.textContent, "Select all");
    allProvidersBtn.dispatch("click");
    flushTimers();
    assert.equal(allProvidersBtn.textContent, "Clear");
    assert.equal(rows.children.length, 17);
    assert.equal(showAllBtn.style.display, "");

    // Clicking "Clear" disables all providers and hides #show-all
    allProvidersBtn.dispatch("click");
    flushTimers();
    assert.equal(rows.children.length, 1);
    assert.equal(rows.children[0].children[0].textContent, "Pick at least one provider.");
    assert.equal(showAllBtn.style.display, "none");

    // Loading a UTF-16LE BOM file and an odd-length UTF-16BE BOM file decodes cleanly
    const utf16leBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Hello from UTF-16LE", "utf16le")]);
    const promptEl = getEl("prompt");
    const fakeEvent = (buf: Buffer) => ({
      target: {
        files: [
          {
            size: buf.length,
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          },
        ],
        value: "chosen.txt",
      },
    });
    fileInput.dispatch("change", fakeEvent(utf16leBytes));
    await new Promise((res) => setTimeout(res, 10));
    flushTimers();
    assert.equal(promptEl.value, "Hello from UTF-16LE");
    assert.equal(fileInput.value, "");

    const bePayload = Buffer.from("Hi BE", "utf16le");
    bePayload.swap16();
    const utf16beOdd = Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload, Buffer.from([0x00])]);
    fileInput.dispatch("change", fakeEvent(utf16beOdd));
    await new Promise((res) => setTimeout(res, 10));
    flushTimers();
    assert.equal(promptEl.value, "Hi BE");
  });

  test("the real binary runs and pipes stdin", () => {
    const r = spawnSync(process.execPath, [CLI, "-m", "gpt-5.5"], {
      input: "piped from a real process",
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /gpt-5\.5/);
    const bad = spawnSync(process.execPath, [CLI, "--nope"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  });
});
