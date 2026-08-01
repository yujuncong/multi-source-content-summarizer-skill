import type {
  CollectionOutputAdapter,
  CollectionSynthesis,
  CollectionSynthesizer,
  SourceDistillation,
  SourceSnapshot,
} from "../domain/contracts.js";
import { AppError } from "../domain/errors.js";
import { CachedSourceDistiller, type CacheKeySourceDistiller } from "./distiller.js";
import type { ClaimedCollection, CollectionRecord, CollectionRepository } from "./repository.js";
import type { SkillCandidateWriter } from "../skills/candidate-writer.js";

export interface CollectionWorkerOptions {
  repository: CollectionRepository;
  distiller: CacheKeySourceDistiller;
  synthesizer: CollectionSynthesizer;
  output: CollectionOutputAdapter;
  candidateWriter?: Pick<SkillCandidateWriter, "write">;
  workerId: string;
  leaseMs?: number;
  retry?: { maxAttempts?: number; baseDelayMs?: number };
}

function appError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof DOMException && error.name === "AbortError") {
    return new AppError({ code: "COLLECTION_CANCELLED", retryable: false, publicMessage: "Collection was cancelled", cause: error });
  }
  return new AppError({ code: "COLLECTION_STAGE_FAILED", retryable: false, publicMessage: "A collection stage failed", cause: error });
}

function stageDistillations(value: Record<string, unknown> | undefined): SourceDistillation[] | undefined {
  return Array.isArray(value?.distillations) ? value.distillations as SourceDistillation[] : undefined;
}

function stageSynthesis(value: Record<string, unknown> | undefined): CollectionSynthesis | undefined {
  return value?.synthesis && typeof value.synthesis === "object" ? value.synthesis as CollectionSynthesis : undefined;
}

function stageReceipt(value: Record<string, unknown> | undefined): { verified: boolean } | undefined {
  return value?.receipt && typeof value.receipt === "object" && "verified" in value.receipt
    ? value.receipt as { verified: boolean }
    : undefined;
}

export class CollectionWorker {
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;

  constructor(private readonly options: CollectionWorkerOptions) {
    this.leaseMs = options.leaseMs ?? 60_000;
    this.maxAttempts = options.retry?.maxAttempts ?? 3;
    this.baseDelayMs = options.retry?.baseDelayMs ?? 1_000;
  }

  async runOnce(signal: AbortSignal): Promise<CollectionRecord | undefined> {
    if (signal.aborted) throw appError(new DOMException("Aborted", "AbortError"));
    const claimed = this.options.repository.claimNext({ workerId: this.options.workerId, leaseMs: this.leaseMs });
    if (!claimed) return undefined;
    const leaseController = new AbortController();
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      try {
        if (!this.options.repository.renewClaim(claimed.id, claimed.claimToken, this.leaseMs)) {
          leaseLost = true;
          leaseController.abort();
        }
      } catch {
        leaseLost = true;
        leaseController.abort();
      }
    }, Math.max(1, Math.floor(this.leaseMs / 3)));
    heartbeat.unref();
    const executionSignal = AbortSignal.any([signal, leaseController.signal]);
    try {
      return await this.execute(claimed, executionSignal);
    } catch (error) {
      if (leaseLost) throw new AppError({ code: "COLLECTION_LEASE_LOST", retryable: true, publicMessage: "Collection ownership was lost", cause: error });
      const safe = signal.aborted
        ? new AppError({ code: "COLLECTION_CANCELLED", retryable: false, publicMessage: "Collection was cancelled", cause: error })
        : appError(error);
      const current = this.options.repository.get(claimed.id);
      if (current && (current.state === "distilling" || current.state === "synthesizing" || current.state === "publishing")) {
        this.options.repository.recordFailureOwned(claimed.id, claimed.claimToken, safe, {
          maxAttempts: this.maxAttempts,
          delayMs: this.baseDelayMs * 2 ** Math.max(0, current.attempts - 1),
        });
      }
      throw safe;
    } finally {
      clearInterval(heartbeat);
      this.options.repository.releaseClaim(claimed.id, claimed.claimToken);
    }
  }

  private async execute(claimed: ClaimedCollection, signal: AbortSignal): Promise<CollectionRecord> {
    const repository = this.options.repository;
    const members = repository.listMembers(claimed.id);
    const ready = members.filter((member): member is Extract<typeof member, { status: "ready" }> => member.status === "ready");
    const snapshots = ready.map((member) => repository.getSnapshot(member.snapshotHash));
    if (snapshots.some((snapshot) => snapshot === undefined)) {
      throw new AppError({ code: "COLLECTION_SOURCE_SNAPSHOT_UNAVAILABLE", retryable: false, publicMessage: "A selected source snapshot is unavailable" });
    }
    const sourceSnapshots = snapshots as SourceSnapshot[];
    let state = repository.get(claimed.id)?.state;
    if (state === "distilling") {
      let distillations = stageDistillations(repository.getStage(claimed.id, "distillations"));
      if (!distillations) {
        const cached = new CachedSourceDistiller({ repository, collectionId: claimed.id, claimToken: claimed.claimToken, inner: this.options.distiller });
        distillations = [];
        for (const snapshot of sourceSnapshots) {
          repository.assertOwnership(claimed.id, claimed.claimToken);
          distillations.push(await cached.distill({ snapshot, instructions: claimed.request.summaryInstructions, signal }));
          repository.assertOwnership(claimed.id, claimed.claimToken);
        }
        repository.putStageOwned(claimed.id, claimed.claimToken, "distillations", {
          distillations,
          missingJobIds: members.filter((member) => member.status === "missing").map((member) => member.jobId),
        });
      }
      state = repository.transitionOwned(claimed.id, claimed.claimToken, "synthesizing").state;
    }
    if (state === "synthesizing") {
      const distillations = stageDistillations(repository.getStage(claimed.id, "distillations"));
      if (!distillations) throw new AppError({ code: "COLLECTION_STAGE_MISSING", retryable: false, publicMessage: "Collection distillation checkpoint is missing" });
      let synthesis = stageSynthesis(repository.getStage(claimed.id, "synthesis"));
      if (!synthesis) {
        repository.assertOwnership(claimed.id, claimed.claimToken);
        synthesis = await this.options.synthesizer.synthesize({ request: claimed.request, members, snapshots: sourceSnapshots, distillations, signal });
        repository.assertOwnership(claimed.id, claimed.claimToken);
        repository.putStageOwned(claimed.id, claimed.claimToken, "synthesis", { synthesis });
      }
      state = repository.transitionOwned(claimed.id, claimed.claimToken, "publishing").state;
    }
    if (state === "publishing") {
      const synthesis = stageSynthesis(repository.getStage(claimed.id, "synthesis"));
      if (!synthesis) throw new AppError({ code: "COLLECTION_STAGE_MISSING", retryable: false, publicMessage: "Collection synthesis checkpoint is missing" });
      let receipt = stageReceipt(repository.getStage(claimed.id, "publish_receipt"));
      if (!receipt) {
        repository.assertOwnership(claimed.id, claimed.claimToken);
        const result = await this.options.output.publish({ collectionId: claimed.id, request: claimed.request, members, snapshots: sourceSnapshots, synthesis, signal });
        repository.assertOwnership(claimed.id, claimed.claimToken);
        if (!result.verified) throw new AppError({ code: "COLLECTION_PUBLISH_UNVERIFIED", retryable: false, publicMessage: "Published collection output could not be verified" });
        receipt = result;
        let candidate: Awaited<ReturnType<SkillCandidateWriter["write"]>> | undefined;
        if (claimed.request.candidateSkill) {
          if (!this.options.candidateWriter) throw new AppError({ code: "SKILL_CANDIDATE_UNAVAILABLE", retryable: false, publicMessage: "Skill candidate output is not configured" });
          candidate = await this.options.candidateWriter.write({ project: claimed.request.obsidian.project, slug: claimed.request.candidateSkill.slug, collectionId: claimed.id, members, synthesis, signal });
          if (!candidate.verified) throw new AppError({ code: "SKILL_CANDIDATE_VERIFY_FAILED", retryable: false, publicMessage: "Skill candidate output could not be verified" });
        }
        repository.putStageOwned(claimed.id, claimed.claimToken, "publish_receipt", { receipt: result, ...(candidate ? { candidate } : {}) });
      }
      if (!receipt.verified) throw new AppError({ code: "COLLECTION_PUBLISH_UNVERIFIED", retryable: false, publicMessage: "Published collection output could not be verified" });
      return repository.transitionOwned(claimed.id, claimed.claimToken, "completed");
    }
    throw new AppError({ code: "COLLECTION_STATE_INVALID", retryable: false, publicMessage: "Collection state cannot be executed" });
  }
}
