import {
  CustomEditor,
  type ExtensionAPI,
} from "@mariozechner/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@mariozechner/pi-tui";

import {
  type CharMotion,
  findCharMotionTarget,
  findWordMotionTarget,
} from "./motions.js";

type Mode = "normal" | "insert";
type Operator = "d" | "c" | "y";

type Pending =
  | { kind: "none" }
  | { kind: "operator"; op: Operator }
  | { kind: "charMotion"; motion: CharMotion }
  | { kind: "operatorCharMotion"; op: Operator; motion: CharMotion }
  | { kind: "g" };

const ESC_LEFT = "\x1b[D";
const ESC_RIGHT = "\x1b[C";
const ESC_UP = "\x1b[A";
const ESC_DOWN = "\x1b[B";
const CTRL_A = "\x01";
const CTRL_E = "\x05";
const CTRL_UNDERSCORE = "\x1f";
const NEWLINE = "\n";

type CustomEditorArgs = ConstructorParameters<typeof CustomEditor>;

type EditorInternals = {
  state?: { lines?: string[]; cursorLine?: number; cursorCol?: number };
  preferredVisualCol?: number | null;
  lastAction?: string | null;
  tui?: { requestRender?: () => void };
};

const CHAR_MOTION_KEYS = new Set<CharMotion>(["f", "F", "t", "T"]);

function isPrintable(data: string): boolean {
  if (data.length === 0) return false;
  for (const ch of data) {
    const code = ch.codePointAt(0);
    if (code === undefined) return false;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export class ModalEditor extends CustomEditor {
  private mode: Mode = "insert";
  private pending: Pending = { kind: "none" };
  private register = "";

  constructor(
    tui: CustomEditorArgs[0],
    theme: CustomEditorArgs[1],
    kb: CustomEditorArgs[2],
  ) {
    super(tui, theme, kb);
  }

  getMode(): Mode { return this.mode; }
  getRegister(): string { return this.register; }
  setRegister(text: string): void { this.register = text; }
  getText(): string { return this.getLines().join("\n"); }

  override handleInput(data: string): void {
    if (this.isEscapeLike(data)) {
      this.handleEscape();
      return;
    }
    if (this.mode === "insert") {
      super.handleInput(data);
      return;
    }
    const pending = this.pending;
    if (pending.kind === "charMotion") {
      this.pending = { kind: "none" };
      this.executeCharMotion(pending.motion, data);
      return;
    }
    if (pending.kind === "operatorCharMotion") {
      this.pending = { kind: "none" };
      this.executeOperatorCharMotion(pending.op, pending.motion, data);
      return;
    }
    if (pending.kind === "operator") {
      this.handleOperatorMotion(pending.op, data);
      return;
    }
    if (pending.kind === "g") {
      this.pending = { kind: "none" };
      if (data === "g") this.moveCursorToBufferStart();
      return;
    }
    this.handleNormalKey(data);
  }

  private isEscapeLike(data: string): boolean {
    return matchesKey(data, "escape") || matchesKey(data, "ctrl+[");
  }

  private handleEscape(): void {
    if (this.pending.kind !== "none") {
      this.pending = { kind: "none" };
      this.requestRender();
      return;
    }
    if (this.mode === "insert") {
      this.mode = "normal";
      this.requestRender();
    } else {
      super.handleInput("\x1b");
    }
  }

  private handleNormalKey(data: string): void {
    switch (data) {
      case "h": super.handleInput(ESC_LEFT); return;
      case "l": super.handleInput(ESC_RIGHT); return;
      case "j": super.handleInput(ESC_DOWN); return;
      case "k": super.handleInput(ESC_UP); return;
      case "0": super.handleInput(CTRL_A); return;
      case "$": super.handleInput(CTRL_E); return;
      case "w": this.moveByWord("forward"); return;
      case "b": this.moveByWord("backward"); return;
      case "G": this.moveCursorToBufferEnd(); return;
      case "g": this.pending = { kind: "g" }; return;
      case "x": this.deleteCharUnderCursor(); return;
      case "D": this.cutToEndOfLine(); return;
      case "C":
        this.cutToEndOfLine();
        this.enterInsert();
        return;
      case "p": this.put(); return;
      case "u": super.handleInput(CTRL_UNDERSCORE); return;
      case "i":
        this.enterInsert();
        return;
      case "I":
        this.moveCursorToFirstNonBlank();
        this.enterInsert();
        return;
      case "a":
        this.mode = "insert";
        if (!this.isCursorAtEol()) super.handleInput(ESC_RIGHT);
        else this.requestRender();
        return;
      case "A":
        super.handleInput(CTRL_E);
        this.enterInsert();
        return;
      case "o":
        super.handleInput(CTRL_E);
        super.handleInput(NEWLINE);
        this.enterInsert();
        return;
      case "O":
        super.handleInput(CTRL_A);
        super.handleInput(NEWLINE);
        super.handleInput(ESC_UP);
        this.enterInsert();
        return;
      case "d":
      case "c":
      case "y":
        this.pending = { kind: "operator", op: data };
        return;
      case "f":
      case "F":
      case "t":
      case "T":
        this.pending = { kind: "charMotion", motion: data };
        return;
    }
    if (!isPrintable(data)) super.handleInput(data);
  }

  private handleOperatorMotion(op: Operator, data: string): void {
    if (data === op) {
      this.pending = { kind: "none" };
      if (op === "d") this.deleteLine();
      else if (op === "c") this.changeLine();
      else this.yankLine();
      return;
    }

    if (data === "w") {
      this.pending = { kind: "none" };
      if (op === "y") return;
      this.cutWordForward(op === "c");
      return;
    }

    if (CHAR_MOTION_KEYS.has(data as CharMotion)) {
      if (op === "y") {
        this.pending = { kind: "none" };
        return;
      }
      this.pending = { kind: "operatorCharMotion", op, motion: data as CharMotion };
      return;
    }

    this.pending = { kind: "none" };
  }

  private moveByWord(direction: "forward" | "backward"): void {
    const text = this.getText();
    const abs = this.cursorToAbs();
    const target = findWordMotionTarget(text, abs, direction);
    if (target === abs) return;
    this.moveCursorToAbs(target);
  }

  private executeCharMotion(motion: CharMotion, target: string): void {
    if (!isPrintable(target)) return;
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    const col = findCharMotionTarget(line, cur.col, motion, target);
    if (col === null || col === cur.col) return;
    this.setCursorColInLine(col);
  }

  private executeOperatorCharMotion(op: Operator, motion: CharMotion, target: string): void {
    if (!isPrintable(target)) return;
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    const landing = findCharMotionTarget(line, cur.col, motion, target);
    if (landing === null) return;

    const isForward = motion === "f" || motion === "t";
    const start = isForward ? cur.col : landing;
    const end = isForward ? Math.min(line.length, landing + 1) : cur.col;
    const lineStart = this.absOfLineStart(cur.line);
    if (this.cutRange(lineStart + start, lineStart + end) && op === "c") {
      this.enterInsert();
    }
  }

  private cutWordForward(enterInsert: boolean): void {
    const text = this.getText();
    const startAbs = this.cursorToAbs();
    const endAbs = findWordMotionTarget(text, startAbs, "forward");
    if (this.cutRange(startAbs, endAbs) && enterInsert) {
      this.enterInsert();
    }
  }

  private deleteCharUnderCursor(): void {
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    if (cur.col >= line.length) return;
    const lineStart = this.absOfLineStart(cur.line);
    this.cutRange(lineStart + cur.col, lineStart + cur.col + 1);
  }

  private cutToEndOfLine(): void {
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    if (cur.col >= line.length) return;
    const lineStart = this.absOfLineStart(cur.line);
    this.cutRange(lineStart + cur.col, lineStart + line.length);
  }

  private deleteLine(): void {
    const lines = this.getLines();
    const cur = this.getCursor();
    const lineIdx = Math.min(cur.line, lines.length - 1);
    const line = lines[lineIdx] ?? "";
    const register = `${line}\n`;

    if (lines.length === 1) {
      this.cutRange(0, line.length, register);
      return;
    }

    let startAbs = this.absOfLineStart(lineIdx);
    let endAbs: number;
    if (lineIdx < lines.length - 1) {
      endAbs = startAbs + line.length + 1;
    } else {
      endAbs = startAbs + line.length;
      if (lineIdx > 0) startAbs -= 1;
    }
    this.cutRange(startAbs, endAbs, register);
  }

  private changeLine(): void {
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    const startAbs = this.absOfLineStart(cur.line);
    this.cutRange(startAbs, startAbs + line.length, `${line}\n`);
    this.enterInsert();
  }

  private yankLine(): void {
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    this.register = `${line}\n`;
  }

  private cutRange(startAbs: number, endAbs: number, register?: string): boolean {
    if (endAbs <= startAbs) {
      if (register !== undefined) this.register = register;
      return false;
    }
    const text = this.getText();
    this.register = register ?? text.slice(startAbs, endAbs);
    this.replaceBuffer(text.slice(0, startAbs) + text.slice(endAbs), startAbs);
    return true;
  }

  private enterInsert(): void {
    this.mode = "insert";
    this.requestRender();
  }

  private put(): void {
    const text = this.register;
    if (!text) return;

    if (text.endsWith("\n")) {
      super.handleInput(CTRL_E);
      super.handleInput(NEWLINE);
      super.insertTextAtCursor(text.slice(0, -1));
      return;
    }

    if (!this.isCursorAtEol()) super.handleInput(ESC_RIGHT);
    super.insertTextAtCursor(text);
  }

  private isCursorAtEol(): boolean {
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    return cur.col >= line.length;
  }

  private absOfLineStart(lineIdx: number): number {
    const lines = this.getLines();
    let abs = 0;
    for (let i = 0; i < lineIdx && i < lines.length; i++) {
      abs += (lines[i]?.length ?? 0) + 1;
    }
    return abs;
  }

  private cursorToAbs(): number {
    const cur = this.getCursor();
    return this.absOfLineStart(cur.line) + cur.col;
  }

  private absToCursor(text: string, abs: number): { line: number; col: number } {
    const lines = text.length === 0 ? [""] : text.split("\n");
    let remaining = Math.max(0, Math.min(abs, text.length));
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (remaining <= line.length) return { line: i, col: remaining };
      remaining -= line.length + 1;
    }
    const last = Math.max(0, lines.length - 1);
    return { line: last, col: (lines[last] ?? "").length };
  }

  private setCursor(line: number, col: number, preferredVisualCol: number | null = col): void {
    const editor = this as unknown as EditorInternals;
    const state = editor.state;
    if (!state || !Array.isArray(state.lines)) return;
    state.cursorLine = line;
    state.cursorCol = col;
    editor.preferredVisualCol = preferredVisualCol;
    editor.lastAction = null;
    editor.tui?.requestRender?.();
  }

  private moveCursorToAbs(abs: number): void {
    const { line, col } = this.absToCursor(this.getText(), abs);
    this.setCursor(line, col);
  }

  private setCursorColInLine(col: number): void {
    const cur = this.getCursor();
    this.setCursor(cur.line, col);
  }

  private moveCursorToFirstNonBlank(): void {
    const cur = this.getCursor();
    const line = this.getLines()[cur.line] ?? "";
    const firstNonBlank = line.search(/\S/);
    this.setCursorColInLine(firstNonBlank === -1 ? 0 : firstNonBlank);
  }

  private moveCursorToBufferStart(): void {
    this.moveCursorToAbs(0);
  }

  private moveCursorToBufferEnd(): void {
    const lines = this.getLines();
    this.setCursor(Math.max(0, lines.length - 1), 0, null);
  }

  private replaceBuffer(text: string, cursorAbs: number): void {
    super.setText(text);
    this.moveCursorToAbs(cursorAbs);
  }

  private requestRender(): void {
    const editor = this as unknown as EditorInternals;
    editor.tui?.requestRender?.();
  }

  override render(width: number): string[] {
    const lines = super.render(width);
    if (lines.length === 0) return lines;
    const label = this.mode === "insert" ? " INSERT " : " NORMAL ";
    const labelW = visibleWidth(label);
    if (labelW >= width) return lines;
    const last = lines.length - 1;
    const lastLine = lines[last] ?? "";
    if (visibleWidth(lastLine) >= labelW) {
      lines[last] = truncateToWidth(lastLine, width - labelW, "") + label;
    } else {
      lines[last] = label;
    }
    return lines;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, kb) => new ModalEditor(tui, theme, kb));
  });
}
