/**
 * @module vscode-iteration-mcp/Terminal/OutputBuffer
 *
 * @file      OutputBuffer.ts
 * @author    Gage Sorrell <gage@sorrell.sh>
 * @copyright (c) 2026 Gage Sorrell
 * @license   MIT
 */

/** The default number of lines one execution's buffer keeps. */
export const DefaultMaxBufferedLines = 10_000;

/** The default number of characters one execution's buffer keeps. */
export const DefaultMaxBufferedCharacters = 1_000_000;

export interface LimitedLines
{
    lineCount: number;
    text: string;
}

export interface BufferedOutput extends LimitedLines
{
    /** True when the buffer dropped output to stay within its caps. */
    truncated: boolean;
}

export interface OutputBufferOptions
{
    maxCharacters?: number;
    maxLines?: number;
}

/*
 * Matches complete escape sequences:
 *   - OSC: ESC ] ... terminated by BEL or ST (ESC \); includes VS Code's OSC 633 shell integration marks.
 *   - DCS, SOS, PM, APC: ESC P|X|^|_ ... ST.
 *   - CSI: ESC [ parameters intermediates final.
 *   - Other two- or three-byte ESC sequences, such as ESC ( B and ESC =.
 *   - 8-bit C1 CSI (0x9B) and OSC (0x9D) forms.
 */
const EscapeSequence = new RegExp(
    [
        "\\u001B\\][\\s\\S]*?(?:\\u0007|\\u001B\\\\)",
        "\\u009D[\\s\\S]*?(?:\\u0007|\\u001B\\\\|\\u009C)",
        "\\u001B[PX^_][\\s\\S]*?\\u001B\\\\",
        "\\u001B\\[[0-?]*[ -/]*[@-~]",
        "\\u009B[0-?]*[ -/]*[@-~]",
        "\\u001B[ -/]*[0-~]"
    ].join("|"),
    "gu"
);

/*
 * Matches a sequence that has started but not finished at the end of a chunk,
 * so it can be held back until the next chunk arrives. String sequences (OSC, DCS,
 * and the like) are incomplete while no BEL or ST follows them; a trailing lone
 * ESC may be the first half of ST.
 */
const IncompleteEscapeSuffix = new RegExp(
    [
        "\\u001B[\\]PX^_](?:[^\\u0007\\u001B]|\\u001B(?!\\\\))*\\u001B?$",
        "\\u009D(?:[^\\u0007\\u009C\\u001B]|\\u001B(?!\\\\))*\\u001B?$",
        "\\u001B\\[[0-?]*[ -/]*$",
        "\\u009B[0-?]*[ -/]*$",
        "\\u001B[ -/]*$"
    ].join("|"),
    "u"
);

/** Longest unfinished sequence held back; longer ones are treated as garbage and released. */
const MaxPendingEscapeLength = 4_096;

/** C0 and C1 control characters other than tab, line feed, and carriage return. */
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose.
const StrayControlCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;

/** Removes ANSI CSI, OSC, and other escape sequences and stray control characters from terminal output. */
export function stripAnsi(text: string): string
{
    return text.replace(EscapeSequence, "").replace(StrayControlCharacters, "");
}

export function normalizeLineEndings(value: string): string
{
    return value.replace(/\r\n?/g, "\n");
}

/** Keeps the last `maxLines` lines of `text`, preserving a trailing newline. */
export function limitLines(text: string, maxLines: number | undefined): LimitedLines
{
    if (text.length === 0)
    {
        return { lineCount: 0, text: "" };
    }

    const hasTrailingNewline = text.endsWith("\n");
    const lines = text.split("\n");
    if (hasTrailingNewline)
    {
        lines.pop();
    }
    const lineCount = lines.length;
    if (maxLines === undefined || maxLines >= lineCount)
    {
        return { lineCount, text };
    }
    const selected = lines.slice(-maxLines);
    return {
        lineCount: selected.length,
        text: `${selected.join("\n")}${hasTrailingNewline ? "\n" : ""}`
    };
}

/**
 * Collects one execution's raw terminal output as plain text lines.
 *
 * Escape sequences are stripped (including ones split across chunks), CRLF becomes LF,
 * and a lone carriage return rewinds the current line the way a terminal does for
 * progress output. The oldest lines are dropped once either cap is exceeded.
 */
export class OutputBuffer
{
    private readonly lines: Array<string> = [];

    private readonly maxCharacters: number;

    private readonly maxLines: number;

    /** Characters held in {@link lines}, counting one newline for each. */
    private storedCharacters = 0;

    private current = "";

    private pendingEscape = "";

    private pendingCarriageReturn = false;

    private wasTruncated = false;

    constructor(options: OutputBufferOptions = {})
    {
        this.maxLines = positiveInteger(options.maxLines, DefaultMaxBufferedLines);
        this.maxCharacters = positiveInteger(options.maxCharacters, DefaultMaxBufferedCharacters);
    }

    get truncated(): boolean
    {
        return this.wasTruncated;
    }

    append(chunk: string): void
    {
        let data = this.pendingEscape + chunk;
        this.pendingEscape = "";
        const incomplete = IncompleteEscapeSuffix.exec(data);
        if (incomplete && incomplete[0].length <= MaxPendingEscapeLength)
        {
            this.pendingEscape = incomplete[0];
            data = data.slice(0, incomplete.index);
        }

        for (const segment of stripAnsi(data).split(/([\r\n])/u))
        {
            this.write(segment);
        }
        this.enforceCaps();
    }

    /** Returns the buffered text, optionally limited to its last `maxLines` lines. */
    read(maxLines?: number): BufferedOutput
    {
        const lines = this.current.length > 0 ? [ ...this.lines, this.current ] : this.lines;
        const text = lines.length === 0
            ? ""
            : `${lines.join("\n")}${this.current.length > 0 ? "" : "\n"}`;
        return { ...limitLines(text, maxLines), truncated: this.wasTruncated };
    }

    /** Writes a single "\r" or "\n", or a run of text without either. */
    private write(segment: string): void
    {
        if (segment.length === 0)
        {
            return;
        }
        if (this.pendingCarriageReturn)
        {
            this.pendingCarriageReturn = false;
            if (segment !== "\n")
            {
                // A lone carriage return rewinds the line, as progress output expects.
                this.current = "";
            }
        }
        if (segment === "\r")
        {
            this.pendingCarriageReturn = true;
            return;
        }
        if (segment === "\n")
        {
            this.lines.push(this.current);
            this.storedCharacters += this.current.length + 1;
            this.current = "";
            return;
        }
        this.current += segment;
    }

    private enforceCaps(): void
    {
        while (this.lines.length > 0 && (
            this.lines.length + (this.current.length > 0 ? 1 : 0) > this.maxLines
            || this.storedCharacters + this.current.length > this.maxCharacters))
        {
            const dropped = this.lines.shift()!;
            this.storedCharacters -= dropped.length + 1;
            this.wasTruncated = true;
        }
        if (this.current.length > this.maxCharacters)
        {
            this.current = this.current.slice(-this.maxCharacters);
            this.wasTruncated = true;
        }
    }
}

function positiveInteger(value: number | undefined, fallback: number): number
{
    return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}
