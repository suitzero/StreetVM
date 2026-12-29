// Run the generated sampler in a real Verilog simulator (Node only).
//
// The testbench clocks the module through `steps` REFINE steps. After
// each step it lowers `en`, reads the whole frame through `peek_addr`,
// and prints the seed and every pixel's sum. Icarus Verilog and
// Verilator both run the same testbench.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CYCLES_PER_REFINE, SCENE } from './sampler.js';
import { ModuleSpec, toVerilog } from './verilog.js';

export type Simulator = 'iverilog' | 'verilator';

export function testbench(top: string, steps: number): string {
  const pixels = SCENE.width * SCENE.height;
  return `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg rst = 1;
  reg en = 0;
  reg [9:0] peek_addr = 0;
  wire hit;
  wire [31:0] seed;
  wire [9:0] pix;
  wire [15:0] peek_data;
  integer k, i;
  ${top} dut(.clk(clk), .rst(rst), .en(en), .peek_addr(peek_addr), .hit(hit), .seed(seed), .pix(pix), .peek_data(peek_data));
  always #5 clk = ~clk;
  initial begin
    @(negedge clk); @(negedge clk);
    rst = 0;
    for (k = 1; k <= ${steps}; k = k + 1) begin
      en = 1;
      for (i = 0; i < ${CYCLES_PER_REFINE}; i = i + 1) begin
        if (k == 1) $display("CYC %0d %0d %0d", i, pix, hit);
        @(negedge clk);
      end
      en = 0;
      $display("STEP %0d SEED %0d PIX %0d", k, seed, pix);
      for (i = 0; i < ${pixels}; i = i + 1) begin
        peek_addr = i;
        #0.01;
        $display("ACC %0d %0d", i, peek_data);
      end
      @(negedge clk);
    end
    $finish;
  end
endmodule
`;
}

export interface StepDump {
  step: number;
  seed: number;
  pix: number;
  sums: number[];
}

export interface Dump {
  /** The hit output on every clock of the first REFINE step. */
  firstStepHits: number[];
  steps: StepDump[];
}

export function parseDump(out: string): Dump {
  const steps: StepDump[] = [];
  const firstStepHits: number[] = [];
  for (const line of out.split('\n')) {
    const c = line.match(/^CYC (\d+) (\d+) (\d+)/);
    if (c) {
      firstStepHits[+c[1]] = +c[3];
      continue;
    }
    const s = line.match(/^STEP (\d+) SEED (\d+) PIX (\d+)/);
    if (s) {
      steps.push({ step: +s[1], seed: +s[2], pix: +s[3], sums: [] });
      continue;
    }
    const a = line.match(/^ACC (\d+) (\d+)/);
    if (a) steps[steps.length - 1].sums[+a[1]] = +a[2];
  }
  return { firstStepHits, steps };
}

export function hasTool(cmd: string): boolean {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    // iverilog prints its version with -V and exits non-zero on --version.
    try {
      execFileSync(cmd, ['-V'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

/** Write the module and testbench to a temp dir, simulate, return stdout. */
export function simulate(spec: ModuleSpec, steps: number, sim: Simulator): string {
  const dir = mkdtempSync(join(tmpdir(), 'streetvm-hdl-'));
  const dut = join(dir, `${spec.name}.v`);
  const tb = join(dir, 'tb.v');
  writeFileSync(dut, toVerilog(spec));
  writeFileSync(tb, testbench(spec.name, steps));
  const opts = { cwd: dir, encoding: 'utf8' as const, maxBuffer: 64 << 20 };
  if (sim === 'iverilog') {
    execFileSync('iverilog', ['-g2012', '-o', join(dir, 'sim'), tb, dut], opts);
    return execFileSync('vvp', ['-n', join(dir, 'sim')], opts);
  }
  execFileSync('verilator', ['--binary', '--timing', '-Wno-fatal', '-Wno-lint', '--top-module', 'tb', '-Mdir', join(dir, 'obj'), tb, dut], opts);
  return execFileSync(join(dir, 'obj', 'Vtb'), [], opts);
}

/** Lint the module alone with Verilator's strictest warnings; returns warnings text. */
export function lint(spec: ModuleSpec): string {
  const dir = mkdtempSync(join(tmpdir(), 'streetvm-lint-'));
  const dut = join(dir, `${spec.name}.v`);
  writeFileSync(dut, toVerilog(spec));
  try {
    execFileSync('verilator', ['--lint-only', '-Wall', dut], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    return '';
  } catch (e) {
    return String((e as { stderr?: string }).stderr ?? e);
  }
}
