import fs from 'node:fs';
import path from 'node:path';

export interface MacroStep {
  action: 'navigate' | 'click' | 'type' | 'press_key';
  url?: string;
  role?: string;
  name?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
}

export interface SavedMacro {
  name: string;
  description: string;
  createdAt: string;
  steps: MacroStep[];
}

/**
 * Teach Mode / Macro Engine:
 * Records user actions in Studio Browser and persists them as reusable semantic recipes.
 */
export class MacroEngine {
  private readonly filePath: string;
  private macros: Record<string, SavedMacro> = {};
  private recording = false;
  private recordedSteps: MacroStep[] = [];

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'macros.json');
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        this.macros = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<string, SavedMacro>;
      }
    } catch {
      this.macros = {};
    }
  }

  private save(): void {
    fs.writeFileSync(this.filePath, JSON.stringify(this.macros, null, 2), 'utf8');
  }

  public isRecording(): boolean {
    return this.recording;
  }

  public startRecording(): void {
    this.recording = true;
    this.recordedSteps = [];
  }

  public recordStep(step: MacroStep): void {
    if (!this.recording) return;
    // Merge consecutive text insertions into one step
    const prev = this.recordedSteps[this.recordedSteps.length - 1];
    if (step.action === 'type' && prev?.action === 'type' && step.text) {
      prev.text = (prev.text ?? '') + step.text;
      return;
    }
    this.recordedSteps.push(step);
  }

  public stopAndSave(name: string, description = ''): SavedMacro {
    this.recording = false;
    const macro: SavedMacro = {
      name,
      description: description || `Recorded macro (${this.recordedSteps.length} steps)`,
      createdAt: new Date().toISOString(),
      steps: [...this.recordedSteps],
    };
    this.macros[name] = macro;
    this.recordedSteps = [];
    this.save();
    return macro;
  }

  public cancelRecording(): void {
    this.recording = false;
    this.recordedSteps = [];
  }

  public list(): SavedMacro[] {
    return Object.values(this.macros);
  }

  public get(name: string): SavedMacro | undefined {
    return this.macros[name];
  }
}
