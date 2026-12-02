import { AssembleResult } from "../assembler/assembler";

export type SimulatorStatus =
  | "ready"
  | "running"
  | "paused"
  | "halted"
  | "error"
  | "waiting_input";

export interface SimulatorState {
  pc: string;
  pcDec: number;
  ac: number;
  acHex: string;
  ir: string;
  mar: string;
  marDec: number;
  mbr: string;
  mMarHex: string;
  inReg: number;
  outReg: number;
  steps: number;
  status: SimulatorStatus;
  output: string[];
  memory: string[];
  lastModified: number;
  lastAccessed: number;
  logMessage: string;
  acIsZero: boolean;
  acIsNegative: boolean;
  canStepBack: boolean;
  canStepForward: boolean;
  cycleTrace: CycleStage[];
}

export interface CycleStage {
  phase: "fetch" | "decode" | "execute";
  description: string;
  changed: string[];
}

type Snapshot = { memory: Uint16Array; pc: number; ac: number; ir: number; mar: number; mbr: number; inReg: number; outReg: number; status: SimulatorStatus; steps: number; output: string[]; lastModified: number; lastAccessed: number; cycleTrace: CycleStage[] };

export class SimulatorEngine {
  private _memory: Uint16Array = new Uint16Array(4096);
  private _pc: number = 0;
  private _ac: number = 0;
  private _ir: number = 0;
  private _mar: number = 0;
  private _mbr: number = 0;
  private _inReg: number = 0;
  private _outReg: number = 0;

  private _status: SimulatorStatus = "ready";
  private _steps: number = 0;
  private _output: string[] = [];
  private _lastModifiedMemory: number = -1;
  private _lastAccessedMemory: number = -1;
  private _history: Snapshot[] = [];
  private _historyIndex = 0;
  private _cycleTrace: CycleStage[] = [];

  public get pc(): number {
    return this._pc;
  }

  public get status(): SimulatorStatus {
    return this._status;
  }

  public loadAssembly(assemblyResult: AssembleResult) {
    this._memory.fill(0);
    this._pc = 0;
    this._ac = 0;
    this._ir = 0;
    this._mar = 0;
    this._mbr = 0;
    this._inReg = 0;
    this._outReg = 0;
    this._steps = 0;
    this._status = "ready";
    this._output = [];
    this._lastModifiedMemory = -1;
    this._lastAccessedMemory = -1;
    this._cycleTrace = [];

    if (assemblyResult.errors.length === 0) {
      for (let i = 0; i < assemblyResult.hex.length; i++) {
        const word = assemblyResult.hex[i].split(": ")[1];
        if (word && word !== "????") {
          this._memory[i] = parseInt(word, 16);
        }
      }
    }
    this._history = [this.snapshot()];
    this._historyIndex = 0;
  }

  private snapshot(): Snapshot {
    return { memory: this._memory.slice(), pc: this._pc, ac: this._ac, ir: this._ir, mar: this._mar, mbr: this._mbr, inReg: this._inReg, outReg: this._outReg, status: this._status, steps: this._steps, output: [...this._output], lastModified: this._lastModifiedMemory, lastAccessed: this._lastAccessedMemory, cycleTrace: this._cycleTrace.map(stage => ({ ...stage, changed: [...stage.changed] })) };
  }

  private recordHistory() {
    this._history.splice(this._historyIndex + 1);
    this._history.push(this.snapshot());
    if (this._history.length > 256) this._history.shift();
    this._historyIndex = this._history.length - 1;
  }

  public navigateHistory(direction: -1 | 1): boolean {
    const index = this._historyIndex + direction;
    if (index < 0 || index >= this._history.length) return false;
    this._historyIndex = index;
    const s = this._history[index];
    this._memory = s.memory.slice();
    this._pc = s.pc; this._ac = s.ac; this._ir = s.ir; this._mar = s.mar;
    this._mbr = s.mbr; this._inReg = s.inReg; this._outReg = s.outReg;
    this._status = s.status; this._steps = s.steps; this._output = [...s.output];
    this._lastModifiedMemory = s.lastModified; this._lastAccessedMemory = s.lastAccessed;
    this._cycleTrace = s.cycleTrace.map(stage => ({ ...stage, changed: [...stage.changed] }));
    return true;
  }

  private registerValues(): Record<string, number> {
    return { PC: this._pc, MAR: this._mar, MBR: this._mbr, IR: this._ir, AC: this._ac, IN: this._inReg, OUT: this._outReg };
  }

  private changedRegisters(before: Record<string, number>): string[] {
    return Object.keys(before).filter(name => before[name] !== this.registerValues()[name]);
  }

  private finishCycle(afterFetch: Record<string, number>) {
    const changed = this.changedRegisters(afterFetch);
    if (this._lastModifiedMemory >= 0) changed.push(`M[${this._lastModifiedMemory.toString(16).toUpperCase().padStart(3, "0")}]`);
    this._cycleTrace[2].changed = changed;
  }

  public step(onMessage?: (msg: string) => void): boolean {
    if (this._status === "halted" || this._status === "waiting_input") {
      return false;
    }

    if (this._pc < 0 || this._pc >= 4096) {
      this._status = "error";
      if (onMessage) {
        onMessage("Erro: Contador de programa fora dos limites da memória.");
      }
      return false;
    }

    const beforeFetch = this.registerValues();
    const fetchedAddress = this._pc;
    this._status = "running";
    this._mar = this._pc;
    this._mbr = this._memory[this._mar];
    this._ir = this._mbr;
    this._pc = (this._pc + 1) & 0x0fff;
    this._steps++;

    const opcode = this._ir >>> 12;
    const operand = this._ir & 0x0fff;
    const afterFetch = this.registerValues();
    const mnemonic = ["JnS", "LOAD", "STORE", "ADD", "SUBT", "INPUT", "OUTPUT", "HALT", "SKIPCOND", "JUMP", operand === 0 ? "CLEAR" : "LOADIMMI", "ADDI", "JUMPI", "LOADI", "STOREI"][opcode] || "Inválida";
    this._cycleTrace = [
      { phase: "fetch", description: `M[${fetchedAddress.toString(16).toUpperCase().padStart(3, "0")}] → IR (${this._ir.toString(16).toUpperCase().padStart(4, "0")})`, changed: this.changedRegisters(beforeFetch) },
      { phase: "decode", description: `${mnemonic} · operando ${operand.toString(16).toUpperCase().padStart(3, "0")}`, changed: [] },
      { phase: "execute", description: `Executa ${mnemonic}`, changed: [] },
    ];

    this._lastAccessedMemory = operand;
    this._lastModifiedMemory = -1;

    switch (opcode) {
      case 0x0: { // JnS
        this._mar = operand;
        this._mbr = this._pc;
        this._memory[this._mar] = this._mbr;
        this._lastModifiedMemory = operand;
        this._pc = (operand + 1) & 0x0fff;
        break;
      }
      case 0x1: { // LOAD
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        this._ac = this.signedWord(this._mbr);
        break;
      }
      case 0x2: { // STORE
        this._mar = operand;
        this._mbr = this.toWord(this._ac);
        this._memory[this._mar] = this._mbr;
        this._lastModifiedMemory = operand;
        break;
      }
      case 0x3: { // ADD
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        this._ac = this.signedWord(this.toWord(this._ac + this.signedWord(this._mbr)));
        break;
      }
      case 0x4: { // SUBT
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        this._ac = this.signedWord(this.toWord(this._ac - this.signedWord(this._mbr)));
        break;
      }
      case 0x5: { // INPUT
        this._status = "waiting_input";
        this._cycleTrace[2].description = "Aguarda entrada para AC";
        this.finishCycle(afterFetch);
        if (onMessage) {
          onMessage("Aguardando entrada de dados (INPUT)...");
        }
        this.recordHistory();
        return false;
      }
      case 0x6: { // OUTPUT
        this._outReg = this._ac;
        this._output.push(String(this._ac));
        break;
      }
      case 0x7: { // HALT
        this._status = "halted";
        this._cycleTrace[2].description = "Encerra a execução";
        this.finishCycle(afterFetch);
        if (onMessage) {
          onMessage("Programa finalizado (HALT).");
        }
        this.recordHistory();
        return false;
      }
      case 0x8: { // SKIPCOND
        let skip = false;
        if (operand === 0x000 && this._ac < 0) skip = true;
        if (operand === 0x400 && this._ac === 0) skip = true;
        if (operand === 0x800 && this._ac > 0) skip = true;
        if (operand === 0xc00 && this._ac !== 0) skip = true;
        if (skip) {
          this._pc = (this._pc + 1) & 0x0fff;
        }
        break;
      }
      case 0x9: { // JUMP
        this._pc = operand;
        break;
      }
      case 0xa: { // LOADIMMI / CLEAR
        this._ac = operand;
        break;
      }
      case 0xb: { // ADDI
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        const ptr = this._mbr & 0x0fff;
        this._mar = ptr;
        this._mbr = this._memory[this._mar];
        this._ac = this.signedWord(this.toWord(this._ac + this.signedWord(this._mbr)));
        break;
      }
      case 0xc: { // JUMPI
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        this._pc = this._mbr & 0x0fff;
        break;
      }
      case 0xd: { // LOADI
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        this._mar = this._mbr & 0x0fff;
        this._mbr = this._memory[this._mar];
        this._lastAccessedMemory = this._mar;
        this._ac = this.signedWord(this._mbr);
        break;
      }
      case 0xe: { // STOREI
        this._mar = operand;
        this._mbr = this._memory[this._mar];
        this._mar = this._mbr & 0x0fff;
        this._mbr = this.toWord(this._ac);
        this._memory[this._mar] = this._mbr;
        this._lastModifiedMemory = this._mar;
        break;
      }
      default: {
        this._status = "error";
        this._cycleTrace[2].description = "Opcode inválido";
        this.finishCycle(afterFetch);
        if (onMessage) {
          onMessage(`Erro: Opcode inválido ${opcode.toString(16).toUpperCase()}`);
        }
        this.recordHistory();
        return false;
      }
    }

    this._status = "paused";
    this.finishCycle(afterFetch);
    this.recordHistory();
    return true;
  }

  public handleInput(value: number) {
    const beforeInput = this.registerValues();
    this._inReg = value;
    this._ac = this.signedWord(this.toWord(value));
    this._status = "paused";
    if (this._cycleTrace[2]?.phase === "execute") {
      this._cycleTrace[2] = { phase: "execute", description: `Entrada ${this._ac} → AC`, changed: this.changedRegisters(beforeInput) };
    }
    this.recordHistory();
  }

  public getState(logMessage?: string): SimulatorState {
    const memArray: string[] = [];
    for (let i = 0; i < 4096; i++) {
      memArray.push(this._memory[i].toString(16).toUpperCase().padStart(4, "0"));
    }

    const currentMMar = this._memory[this._mar & 0x0fff] || 0;

    return {
      pc: this._pc.toString(16).toUpperCase().padStart(3, "0"),
      pcDec: this._pc,
      ac: this._ac,
      acHex: this.toWord(this._ac).toString(16).toUpperCase().padStart(4, "0"),
      ir: this._ir.toString(16).toUpperCase().padStart(4, "0"),
      mar: this._mar.toString(16).toUpperCase().padStart(3, "0"),
      marDec: this._mar,
      mbr: this._mbr.toString(16).toUpperCase().padStart(4, "0"),
      mMarHex: currentMMar.toString(16).toUpperCase().padStart(4, "0"),
      inReg: this._inReg,
      outReg: this._outReg,
      steps: this._steps,
      status: this._status,
      output: this._output,
      memory: memArray,
      lastModified: this._lastModifiedMemory,
      lastAccessed: this._lastAccessedMemory,
      logMessage: logMessage || "",
      acIsZero: this._ac === 0,
      acIsNegative: this._ac < 0,
      canStepBack: this._historyIndex > 0,
      canStepForward: this._historyIndex < this._history.length - 1,
      cycleTrace: this._cycleTrace,
    };
  }

  private toWord(value: number): number {
    return value & 0xffff;
  }

  private signedWord(value: number): number {
    const word = this.toWord(value);
    return word & 0x8000 ? word - 0x10000 : word;
  }
}
