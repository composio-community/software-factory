import fs from "node:fs/promises";
import path from "node:path";
import {
  BenchmarkReportSchema,
  EvalSuiteSchema,
  EvolutionLogEntrySchema,
  RepoProfileSchema,
  StationOverridesSchema,
  type BenchmarkReport,
  type EvalSuite,
  type EvolutionLogEntry,
  type RepoProfile,
  type StationOverrides,
} from "../types.js";

export const FACTORY_DIR_NAME = ".factory";

export interface FactorySnapshot {
  profile: RepoProfile;
  tasteMd: string;
  overrides: StationOverrides;
}

export class FactoryStore {
  readonly factoryDir: string;

  constructor(readonly repoPath: string) {
    this.factoryDir = path.join(repoPath, FACTORY_DIR_NAME);
  }

  async ensureDirs(): Promise<void> {
    await fs.mkdir(path.join(this.factoryDir, "runs"), { recursive: true });
  }

  async exists(): Promise<boolean> {
    try {
      await fs.stat(path.join(this.factoryDir, "profile.json"));
      return true;
    } catch {
      return false;
    }
  }

  async saveProfile(profile: RepoProfile): Promise<void> {
    await this.ensureDirs();
    const validated = RepoProfileSchema.parse(profile);
    await fs.writeFile(
      path.join(this.factoryDir, "profile.json"),
      JSON.stringify(validated, null, 2) + "\n",
      "utf8"
    );
  }

  async loadProfile(): Promise<RepoProfile> {
    const raw = await fs.readFile(
      path.join(this.factoryDir, "profile.json"),
      "utf8"
    );
    return RepoProfileSchema.parse(JSON.parse(raw));
  }

  async saveTaste(markdown: string): Promise<void> {
    await this.ensureDirs();
    await fs.writeFile(
      path.join(this.factoryDir, "taste.md"),
      markdown.trimEnd() + "\n",
      "utf8"
    );
  }

  async loadTaste(): Promise<string> {
    try {
      return await fs.readFile(path.join(this.factoryDir, "taste.md"), "utf8");
    } catch {
      return "# Repository Taste & Conventions\n\n- Keep diffs minimal and well-tested.\n";
    }
  }

  async saveOverrides(overrides: StationOverrides): Promise<void> {
    await this.ensureDirs();
    const validated = StationOverridesSchema.parse(overrides);
    await fs.writeFile(
      path.join(this.factoryDir, "overrides.json"),
      JSON.stringify(validated, null, 2) + "\n",
      "utf8"
    );
  }

  async loadOverrides(): Promise<StationOverrides> {
    try {
      const raw = await fs.readFile(
        path.join(this.factoryDir, "overrides.json"),
        "utf8"
      );
      return StationOverridesSchema.parse(JSON.parse(raw));
    } catch {
      return StationOverridesSchema.parse({});
    }
  }

  async saveEvals(suite: EvalSuite): Promise<void> {
    await this.ensureDirs();
    const validated = EvalSuiteSchema.parse(suite);
    await fs.writeFile(
      path.join(this.factoryDir, "evals.json"),
      JSON.stringify(validated, null, 2) + "\n",
      "utf8"
    );
  }

  async loadEvals(): Promise<EvalSuite> {
    const raw = await fs.readFile(
      path.join(this.factoryDir, "evals.json"),
      "utf8"
    );
    return EvalSuiteSchema.parse(JSON.parse(raw));
  }

  async saveRunReport(report: BenchmarkReport, markdownCard: string): Promise<string> {
    await this.ensureDirs();
    const validated = BenchmarkReportSchema.parse(report);
    const runDir = path.join(this.factoryDir, "runs", validated.run_id);
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(
      path.join(runDir, "report.json"),
      JSON.stringify(validated, null, 2) + "\n",
      "utf8"
    );
    await fs.writeFile(path.join(runDir, "report.md"), markdownCard, "utf8");
    await fs.writeFile(
      path.join(this.factoryDir, "latest-run.json"),
      JSON.stringify({ run_id: validated.run_id }, null, 2) + "\n",
      "utf8"
    );
    return runDir;
  }

  async loadLatestReport(): Promise<BenchmarkReport | null> {
    try {
      const pointer = JSON.parse(
        await fs.readFile(path.join(this.factoryDir, "latest-run.json"), "utf8")
      ) as { run_id: string };
      const raw = await fs.readFile(
        path.join(this.factoryDir, "runs", pointer.run_id, "report.json"),
        "utf8"
      );
      return BenchmarkReportSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async appendEvolutionLog(entry: EvolutionLogEntry): Promise<void> {
    await this.ensureDirs();
    const validated = EvolutionLogEntrySchema.parse(entry);
    await fs.appendFile(
      path.join(this.factoryDir, "evolution-log.jsonl"),
      JSON.stringify(validated) + "\n",
      "utf8"
    );
  }

  async loadEvolutionLog(): Promise<EvolutionLogEntry[]> {
    try {
      const raw = await fs.readFile(
        path.join(this.factoryDir, "evolution-log.jsonl"),
        "utf8"
      );
      return raw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => EvolutionLogEntrySchema.parse(JSON.parse(line)));
    } catch {
      return [];
    }
  }

  async getCurrentGeneration(): Promise<number> {
    const entries = await this.loadEvolutionLog();
    let maxGen = 0;
    for (const entry of entries) {
      if (entry.accepted && entry.to_generation > maxGen) {
        maxGen = entry.to_generation;
      }
    }
    return maxGen;
  }

  async snapshotConfig(): Promise<FactorySnapshot> {
    return {
      profile: await this.loadProfile(),
      tasteMd: await this.loadTaste(),
      overrides: await this.loadOverrides(),
    };
  }

  async restoreConfig(snapshot: FactorySnapshot): Promise<void> {
    await this.saveProfile(snapshot.profile);
    await this.saveTaste(snapshot.tasteMd);
    await this.saveOverrides(snapshot.overrides);
  }
}
