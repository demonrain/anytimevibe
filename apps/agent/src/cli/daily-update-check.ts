type DailyUpdateCheckDependencies = {
  now(): number;
  allowed(): boolean;
  checks: Record<string, () => Promise<void | false>> | (() => Record<string, () => Promise<void | false>>);
  lastChecked: Record<string, number>;
  save(state: Record<string, number>): Promise<void>;
};

/** Best-effort version checks only. Installation remains an explicit user action. */
export class DailyUpdateCheck {
  private readonly running = new Set<string>();
  private saving: Promise<void> = Promise.resolve();
  private readonly attempted = new Map<string, number>();
  private readonly checked: Record<string, number>;

  constructor(private readonly dependencies: DailyUpdateCheckDependencies) {
    this.checked = { ...dependencies.lastChecked };
  }

  async tick(): Promise<void> {
    if (!this.dependencies.allowed()) return;
    const checks = typeof this.dependencies.checks === "function" ? this.dependencies.checks() : this.dependencies.checks;
    await Promise.all(Object.entries(checks).map(async ([key, check]) => {
      if (this.running.has(key) || !this.dependencies.allowed()) return;
      const now = this.dependencies.now();
      const last = this.checked[key];
      if (Number.isFinite(last) && last! <= now && now - last! < 24 * 60 * 60 * 1000) return;
      const attempt = this.attempted.get(key);
      if (attempt !== undefined && attempt <= now && now - attempt < 60 * 60 * 1000) return;
      this.attempted.set(key, now);
      this.running.add(key);
      try {
        if (await check() === false) return;
        const completedAt = this.dependencies.now();
        // Merge inside the write queue, not before another check's save completes.
        const write = this.saving.then(async () => {
          const completed = { ...this.checked, [key]: completedAt };
          await this.dependencies.save(completed);
          Object.assign(this.checked, completed);
        });
        this.saving = write.catch(() => undefined);
        await write;
      } catch {
        // Offline checks retry on a later tick; one failed source must not block the other.
      } finally { this.running.delete(key); }
    }));
  }
}
