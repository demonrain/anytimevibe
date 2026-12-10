type DailyUpdateCheckDependencies = {
  now(): number;
  allowed(): boolean;
  checks: Record<string, () => Promise<void | false>>;
  lastChecked: Record<string, number>;
  save(state: Record<string, number>): Promise<void>;
};

/** Best-effort version checks only. Installation remains an explicit user action. */
export class DailyUpdateCheck {
  private running = false;
  private readonly attempted = new Map<string, number>();
  private readonly checked: Record<string, number>;

  constructor(private readonly dependencies: DailyUpdateCheckDependencies) {
    this.checked = { ...dependencies.lastChecked };
  }

  async tick(): Promise<void> {
    if (this.running || !this.dependencies.allowed()) return;
    this.running = true;
    try {
      for (const [key, check] of Object.entries(this.dependencies.checks)) {
        if (!this.dependencies.allowed()) break;
        const now = this.dependencies.now();
        const last = this.checked[key];
        if (Number.isFinite(last) && last! <= now && now - last! < 24 * 60 * 60 * 1000) continue;
        const attempt = this.attempted.get(key);
        if (attempt !== undefined && attempt <= now && now - attempt < 60 * 60 * 1000) continue;
        this.attempted.set(key, now);
        try {
          if (await check() === false) continue;
          const completed = { ...this.checked, [key]: this.dependencies.now() };
          await this.dependencies.save(completed);
          Object.assign(this.checked, completed);
        } catch {
          // Offline checks retry on a later tick; one failed source must not block the other.
        }
      }
    } finally {
      this.running = false;
    }
  }
}
