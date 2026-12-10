/**
 * @module vscode-iteration-mcp/Test/Unit/OutputBuffer.test
 *
 * @file      OutputBuffer.test.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
    OutputBuffer,
    limitLines,
    normalizeLineEndings,
    stripAnsi
} from "../../Terminal/OutputBuffer";

test("stripAnsi removes SGR colors and cursor movement", () =>
{
    assert.equal(stripAnsi("\u001B[1;31mred\u001B[0m plain"), "red plain");
    assert.equal(stripAnsi("a\u001B[2Kb\u001B[10;20Hc\u001B[?25ld"), "abcd");
});

test("stripAnsi removes OSC sequences ended by BEL or ST, including shell integration marks", () =>
{
    assert.equal(stripAnsi("\u001B]0;window title\u0007prompt> "), "prompt> ");
    assert.equal(stripAnsi("\u001B]633;C\u001B\\output\u001B]633;D;0\u0007"), "output");
    assert.equal(stripAnsi("\u001B]8;;https://example.com\u001B\\link\u001B]8;;\u001B\\"), "link");
});

test("stripAnsi removes charset selection, keypad modes, DCS strings, and stray control characters", () =>
{
    assert.equal(stripAnsi("\u001B(Bx\u001B=y\u001B>z"), "xyz");
    assert.equal(stripAnsi("\u001BPq#0;2;0;0;0\u001B\\after"), "after");
    assert.equal(stripAnsi("bell\u0007 back\u0008space"), "bell backspace");
    assert.equal(stripAnsi("\u009B31mc1\u009B0m"), "c1");
});

test("stripAnsi keeps tabs, newlines, carriage returns, and non-ASCII text", () =>
{
    assert.equal(stripAnsi("a\tb\r\nc\nü ✓ 日本"), "a\tb\r\nc\nü ✓ 日本");
});

test("normalizeLineEndings converts CRLF and CR to LF", () =>
{
    assert.equal(normalizeLineEndings("a\r\nb\rc\n"), "a\nb\nc\n");
});

test("limitLines keeps the last lines and preserves a trailing newline", () =>
{
    assert.deepEqual(limitLines("", 3), { lineCount: 0, text: "" });
    assert.deepEqual(limitLines("a\nb\nc\n", undefined), { lineCount: 3, text: "a\nb\nc\n" });
    assert.deepEqual(limitLines("a\nb\nc\n", 5), { lineCount: 3, text: "a\nb\nc\n" });
    assert.deepEqual(limitLines("a\nb\nc\n", 2), { lineCount: 2, text: "b\nc\n" });
    assert.deepEqual(limitLines("a\nb\nc", 1), { lineCount: 1, text: "c" });
});

test("OutputBuffer joins chunks into plain lines", () =>
{
    const buffer = new OutputBuffer();
    assert.deepEqual(buffer.read(), { lineCount: 0, text: "", truncated: false });
    buffer.append("\u001B[32mone\u001B[0m\r\ntw");
    buffer.append("o\r\nthree");
    assert.deepEqual(buffer.read(), { lineCount: 3, text: "one\ntwo\nthree", truncated: false });
    buffer.append("\n");
    assert.deepEqual(buffer.read(), { lineCount: 3, text: "one\ntwo\nthree\n", truncated: false });
});

test("OutputBuffer strips escape sequences split across chunks", () =>
{
    const buffer = new OutputBuffer();
    buffer.append("start\u001B[3");
    buffer.append("1mred\u001B");
    buffer.append("[0m \u001B]633;D;");
    buffer.append("0\u001B");
    buffer.append("\\end\n");
    assert.equal(buffer.read().text, "startred end\n");
});

test("OutputBuffer does not hold back text after a complete OSC sequence", () =>
{
    const buffer = new OutputBuffer();
    buffer.append("\u001B]633;A\u001B\\prompt");
    assert.equal(buffer.read().text, "prompt");
});

test("OutputBuffer treats a lone carriage return as rewinding the line, even across chunks", () =>
{
    const buffer = new OutputBuffer();
    buffer.append("10%\r50%\r");
    buffer.append("100%\r");
    buffer.append("\ndone\n");
    assert.equal(buffer.read().text, "100%\ndone\n");
});

test("OutputBuffer drops the oldest lines past maxLines and reports truncation", () =>
{
    const buffer = new OutputBuffer({ maxLines: 3 });
    buffer.append("1\n2\n3\n");
    assert.deepEqual(buffer.read(), { lineCount: 3, text: "1\n2\n3\n", truncated: false });
    buffer.append("4\n5");
    assert.deepEqual(buffer.read(), { lineCount: 3, text: "3\n4\n5", truncated: true });
    assert.equal(buffer.truncated, true);
});

test("OutputBuffer drops the oldest output past maxCharacters", () =>
{
    const buffer = new OutputBuffer({ maxCharacters: 8 });
    buffer.append("aaa\nbbb\n");
    assert.equal(buffer.read().truncated, false);
    buffer.append("ccc\n");
    assert.deepEqual(buffer.read(), { lineCount: 2, text: "bbb\nccc\n", truncated: true });

    const long = new OutputBuffer({ maxCharacters: 4 });
    long.append("0123456789");
    assert.deepEqual(long.read(), { lineCount: 1, text: "6789", truncated: true });
});

test("OutputBuffer read applies maxLines without changing the buffer", () =>
{
    const buffer = new OutputBuffer();
    buffer.append("a\nb\nc\n");
    assert.deepEqual(buffer.read(2), { lineCount: 2, text: "b\nc\n", truncated: false });
    assert.deepEqual(buffer.read(1), { lineCount: 1, text: "c\n", truncated: false });
    assert.equal(buffer.read().lineCount, 3);
});

test("OutputBuffer releases an unterminated sequence that grows past the pending limit", () =>
{
    const buffer = new OutputBuffer();
    buffer.append(`\u001B]633;E;${"x".repeat(5_000)}`);
    buffer.append("\nvisible\n");
    assert.match(buffer.read().text, /visible\n$/u);
});

test("OutputBuffer ignores invalid caps and uses the defaults", () =>
{
    const buffer = new OutputBuffer({ maxCharacters: 0, maxLines: -1 });
    buffer.append("a\nb\n");
    assert.deepEqual(buffer.read(), { lineCount: 2, text: "a\nb\n", truncated: false });
});
