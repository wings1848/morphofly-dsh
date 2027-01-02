/** Shared live/prepared observations for Session page and lifecycle consumers. */

import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId , SessionLogOffset as SessionLogOffsetType , SessionSeqCursor } from '@deepseek-ai/dsh-session'
import { SESSION_DATA_CORRUPT } from '@deepseek-ai/dsh-session-data'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import {
  SESSION_QUERY_DEFAULT_COLD_OPEN_HEAP_MULTIPLIER,
  SESSION_QUERY_DEFAULT_COLD_OPEN_HEAP_SHARE,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_BYTES,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SessionQueryError,
} from './config.ts'
import { ColdOpenBudget } from './cold-open-budget.ts'

/** One exact immutable Session cut retained for the caller's read lifetime. */
export interface SessionObservation extends Disposable {
  /** Whether the cut came from an attached Session or a retained preparation. */
  readonly source: 'live' | 'prepared'
  /** Immutable Session identity metadata. */
  readonly header: SessionHeader
  /** Exact fork-inherited event count paired with {@link header}. */
  readonly inheritedEventCount: SessionLogOffsetType
  /** How many of {@link events} were stored; the rest are synthetic interrupted-turn closers. */
  readonly persistedEventCount?: SessionLogOffsetType
  /**
   * Immutable contiguous events at {@link cursor}. A live observation
   * materializes this array on first read, so a consumer that reads only the
   * header, cursor, or projections never copies the log.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * Compute Session-derived data through its owning Projection state or read event payloads explicitly with `readEvents()`.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   */
  readonly events: readonly SessionEvent[]
  /** Last observed event seq, or -1 for an empty log. */
  readonly cursor: SessionSeqCursor
  /** Durable source revision for a cold prepared observation. */
  readonly revision?: SessionPersistenceRevision
  /** Exact projection baseline at {@link cursor}, when the registry is mounted. */
  readonly projections?: ProjectionSnapshot
  /** Read-only data under this observation: a live Session's view, or the data a cold read opened. */
  readonly data: ReadonlySessionData
  /**
   * Retain the same immutable cut for another Host owner.
   * @returns an independently disposable lease over this observation.
   */
  retain(): SessionObservation
}

/** Bounds this reader applies to cold prepared observations. */
export interface SessionObservationLimits {
  /** Estimated heap bytes retained by unpinned entries; `0` disables the byte bound. */
  readonly cacheBytes?: number
  /** Share of free V8 heap one cold open may estimate; `0` disables the guard. */
  readonly coldOpenHeapShare?: number
  /** Estimated heap bytes per stored artifact byte. */
  readonly coldOpenHeapMultiplier?: number
  /** Shared budget for every cold-open path; defaults to one built from the two fields above. */
  readonly coldOpenBudget?: ColdOpenBudget
}

/** Projection work and cancellation requested for one exact observation. */
export interface SessionObservationOptions {
  /** Optional cancellation while resolving a cold source. */
  readonly signal?: AbortSignal
  /** Whether to compute every projection or leave projection state untouched. */
  readonly projectionMode?: 'all' | 'none'
}

/**
 * One reusable cold observation: read-only data opened over the exact
 * balanced log, valid while the producing persistence instance still reports
 * the same revision.
 */
interface PreparedEntry {
  /** How many of the balanced log's events were stored; the rest are the synthetic closers. */
  readonly persistedEventCount: SessionLogOffsetType
  /** Stable service identity whose `stat` produced this revision; proxy references are not instance identities. */
  readonly persistenceIdentity: symbol
  /** Durable revision observed by `stat` immediately before the log read. */
  readonly revision: SessionPersistenceRevision
  /** Read-only data opened from the stored log; projection state for this entry is keyed by it. */
  readonly data: ReadonlySessionData
  /** Immutable balanced log (stored events plus in-memory interrupted-turn closers). */
  readonly events: readonly SessionEvent[]
  /** Estimated heap bytes this entry retains, from the stored artifact size. */
  readonly bytes: number
  /** Active observation leases; a pinned entry (`refs > 0`) is never evicted. */
  refs: number
}

/**
 * Builds point observations without a corpus listing preflight.
 *
 * Cold reads are cached per session id, keyed by the persistence instance and
 * the `stat` revision observed before the log read: an unchanged revision
 * reuses the opened data without re-reading the log. The cache is bounded
 * by `cacheCapacity` entries and by `cacheBytes` of estimated heap
 * (least-recently-used unpinned entries are evicted past either bound), and
 * entries pinned by active leases survive eviction and replacement — a lease's
 * cut stays valid for the lease lifetime even after a newer revision lands.
 * A cache miss prices the stored artifact through `coldOpenHeapShare` of the
 * free V8 heap before reading it, and refuses an oversized open.
 */
export class SessionObservationReader {
  private readonly cache = new Map<SessionId, PreparedEntry>()
  private readonly cacheBytes: number
  private readonly budget: ColdOpenBudget
  /** Running estimate of the heap bytes the cache retains. */
  private retainedBytes = 0

  /**
   * @param ctx - context that injects `sessions` and `sessionProjections`; persistence and Session data stay optional.
   * @param cacheCapacity - maximum unpinned cold observations retained for reuse.
   * @param limits - byte budget and cold-open guard policy; defaults come from `config.ts`.
   */
  constructor(
    private readonly ctx: Context,
    private readonly cacheCapacity: number = SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
    limits: SessionObservationLimits = {},
  ) {
    this.cacheBytes = limits.cacheBytes ?? SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_BYTES
    this.budget = limits.coldOpenBudget ?? new ColdOpenBudget(
      limits.coldOpenHeapShare ?? SESSION_QUERY_DEFAULT_COLD_OPEN_HEAP_SHARE,
      limits.coldOpenHeapMultiplier ?? SESSION_QUERY_DEFAULT_COLD_OPEN_HEAP_MULTIPLIER,
    )
  }

  /**
   * Observe one live-preferred Session and retain a cold preparation until disposal.
   * @param sessionId - logical Session identity.
   * @param options - cancellation and all-or-none projection computation for this read.
   * @returns one exact immutable observation.
   * @throws {@link SessionQueryError} `SESSION_QUERY_SESSION_TOO_LARGE` when a cold open exceeds its heap share.
   * @throws {@link SessionQueryError} with code `SESSION_QUERY_CORRUPT_SESSION` when live or prepared projection computation fails.
   */
  async read(
    sessionId: SessionId,
    options: SessionObservationOptions = {},
  ): Promise<SessionObservation> {
    const { signal, projectionMode = 'all' } = options
    for (;;) {
      throwIfObservationAborted(signal)
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) return this.live(live, projectionMode)
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) throw notFound(sessionId)

      const snapshot = await this.statSource(persistence, sessionId, signal)
      const attachedDuringStat = this.ctx.sessions.get(sessionId)
      if (attachedDuringStat !== undefined) return this.live(attachedDuringStat, projectionMode)
      let entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision)
      if (entry === undefined) {
        // Price and reserve the read before it materializes anything, so a
        // concurrent open cannot spend the same free headroom.
        const release = this.budget.reserve(sessionId, snapshot.sizeBytes)
        try {
          let data: ReadonlySessionData
          try {
            data = await this.loadSource(sessionId, signal)
          } catch (error: unknown) {
            if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error
            // A live owner that attached meanwhile is the fresher source, so
            // retry the live path. Otherwise the stored log failed restore validation.
            if (this.ctx.sessions.get(sessionId) !== undefined) continue
            throw new SessionQueryError(
              `stored session "${sessionId}" is corrupt: ${error.message}`,
              'SESSION_QUERY_CORRUPT_SESSION',
              { cause: error.cause },
            )
          }
          throwIfObservationAborted(signal)
          const attached = this.ctx.sessions.get(sessionId)
          if (attached !== undefined) return this.live(attached, projectionMode)
          entry = {
            persistedEventCount: data.persistedEventCount ?? data.seq,
            persistenceIdentity: persistence.identity,
            revision: snapshot.revision,
            data,
            // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
            events: data.snapshotEvents(),
            bytes: this.budget.estimate(snapshot.sizeBytes),
            refs: 0,
          }
          this.store(sessionId, entry)
        } finally {
          release()
        }
      }

      let projections: ProjectionSnapshot | undefined
      try {
        projections = projectionMode === 'none' ? undefined : this.preparedProjections(entry)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if (projections !== undefined && 'error' in projections) throw projections.error
      } catch (error: unknown) {
        throw new SessionQueryError(
          `failed to project session "${sessionId}": ${errorMessage(error)}`,
          'SESSION_QUERY_CORRUPT_SESSION',
          { cause: error },
        )
      }
      return this.preparedLease(sessionId, entry, projections)
    }
  }

  /** Observe the stored snapshot, mapping absence and backend failures to the query taxonomy. */
  private async statSource(
    persistence: SessionPersistence,
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<SessionPersistenceSnapshot> {
    let snapshot: SessionPersistenceSnapshot | undefined
    try {
      snapshot = await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw mapPersistenceFailure(sessionId, error)
    }
    throwIfObservationAborted(signal)
    if (snapshot === undefined) throw notFound(sessionId)
    if (snapshot.header.id !== sessionId) {
      throw new SessionQueryError(
        `session persistence returned "${snapshot.header.id}" for "${sessionId}"`,
        'SESSION_QUERY_SOURCE_CONFLICT',
      )
    }
    return snapshot
  }

  /** Open the complete balanced cold log for reading, mapping backend failures to the query taxonomy; validation failures pass through. */
  private async loadSource(
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<ReadonlySessionData> {
    const service = this.ctx.get('sessionData')
    if (service === undefined) {
      throw new SessionQueryError(
        `failed to observe session "${sessionId}": no SessionData provider is mounted`,
        'SESSION_QUERY_PERSISTENCE_FAILED',
      )
    }
    try {
      return await service.open(sessionId, { mode: 'read', ...signal === undefined ? {} : { signal } })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw hasCode(error, SESSION_DATA_CORRUPT) ? error : mapPersistenceFailure(sessionId, error)
    }
  }

  /** Return a still-valid cached entry and mark it most recently used. */
  private cachedEntry(
    persistenceIdentity: symbol,
    sessionId: SessionId,
    revision: SessionPersistenceRevision,
  ): PreparedEntry | undefined {
    const cached = this.cache.get(sessionId)
    if (cached === undefined || cached.persistenceIdentity !== persistenceIdentity || cached.revision !== revision) {
      return undefined
    }
    this.cache.delete(sessionId)
    this.cache.set(sessionId, cached)
    return cached
  }

  /** Insert or replace the entry for one id, then evict past the entry and byte bounds. */
  private store(sessionId: SessionId, entry: PreparedEntry): void {
    // Replacing a stale revision only drops the map's reference; live leases
    // keep the old entry alive through their own references.
    const replaced = this.cache.get(sessionId)
    if (replaced !== undefined) this.retainedBytes -= replaced.bytes
    this.cache.delete(sessionId)
    this.cache.set(sessionId, entry)
    this.retainedBytes += entry.bytes
    this.evictPastCapacity(entry)
  }

  /**
   * Evict oldest unpinned entries until the cache fits its entry and byte
   * bounds again. Runs on store and whenever a lease release unpins an entry,
   * so leases that pinned every candidate cannot leave the cache over budget
   * for good.
   * @param keep - the entry being stored, about to be leased; never evicted.
   */
  private evictPastCapacity(keep?: PreparedEntry): void {
    for (const [id, candidate] of this.cache) {
      if (this.withinBounds()) return
      if (candidate === keep || candidate.refs > 0) continue
      this.cache.delete(id)
      this.retainedBytes -= candidate.bytes
    }
  }

  /** Whether the retained cache fits both the entry count and the byte budget. */
  private withinBounds(): boolean {
    return this.cache.size <= this.cacheCapacity
      && (this.cacheBytes === 0 || this.retainedBytes <= this.cacheBytes)
  }


  /** Build one disposable lease over a cached entry, pinning it until every lease releases. */
  private preparedLease(
    sessionId: SessionId,
    entry: PreparedEntry,
    projections: ProjectionSnapshot | undefined,
  ): SessionObservation {
    entry.refs += 1
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'prepared',
        header: entry.data.header,
        inheritedEventCount: entry.data.inheritedEventCount,
        persistedEventCount: entry.persistedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        events: entry.events,
        cursor: entry.events.at(-1)?.seq ?? -1,
        revision: entry.revision,
        ...projections === undefined ? {} : { projections },
        data: entry.data,
        retain: () => {
          if (disposed) throw new Error(`session observation "${sessionId}" is disposed`)
          entry.refs += 1
          return lease()
        },
        [Symbol.dispose]: () => {
          if (disposed) return
          disposed = true
          entry.refs -= 1
          if (entry.refs === 0) this.evictPastCapacity()
        },
      }
    }
    return lease()
  }

  private live(
    session: Session,
    projectionMode: NonNullable<SessionObservationOptions['projectionMode']>,
  ): SessionObservation {
    // The cut is the log length now. The log only appends, so the prefix
    // below `seq` is the same array whenever a consumer first reads `events`.
    const seq = session.seq
    let materialized: readonly SessionEvent[] | undefined
    let projections: ProjectionSnapshot | undefined
    try {
      projections = projectionMode === 'none'
        ? undefined
        : this.ctx.sessionProjections.getProjections(session)
      // A unit stopped by a failed transition fails the read as its own fold did.
      if (projections !== undefined && 'error' in projections) throw projections.error
    } catch (error: unknown) {
      throw new SessionQueryError(
        `failed to project session "${session.id}": ${errorMessage(error)}`,
        'SESSION_QUERY_CORRUPT_SESSION',
        { cause: error },
      )
    }
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'live',
        header: session.header,
        inheritedEventCount: session.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        get events() {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          materialized ??= session.snapshotEvents(SessionLogOffset(0), seq)
          return materialized
        },
        cursor: seq === 0 ? -1 : SessionSeq(seq - 1),
        ...projections === undefined ? {} : { projections },
        data: session.readonlyView(),
        retain: () => {
          if (disposed) throw new Error(`session observation "${session.id}" is disposed`)
          return lease()
        },
        [Symbol.dispose]: () => { disposed = true },
      }
    }
    return lease()
  }

  private preparedProjections(entry: PreparedEntry): ProjectionSnapshot | undefined {
    return this.ctx.sessionProjections.getProjections(entry.data)
  }
}


function throwIfObservationAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw new SessionQueryError(
    'session observation was aborted',
    'SESSION_QUERY_ABORTED',
    { cause: signal.reason },
  )
}

function mapPersistenceFailure(sessionId: SessionId, error: unknown): SessionQueryError {
  if (hasErrorName(error, 'SessionPersistenceNotFoundError')) return notFound(sessionId, error)
  if (hasErrorName(error, 'SessionPersistenceCorruptionError')) {
    return new SessionQueryError(
      `stored session "${sessionId}" is corrupt: ${error.message}`,
      'SESSION_QUERY_CORRUPT_SESSION',
      { cause: error },
    )
  }
  return new SessionQueryError(
    `failed to observe session "${sessionId}": ${errorMessage(error)}`,
    'SESSION_QUERY_PERSISTENCE_FAILED',
    { cause: error },
  )
}

function notFound(sessionId: SessionId, cause?: unknown): SessionQueryError {
  return new SessionQueryError(
    `session "${sessionId}" not found`,
    'SESSION_QUERY_SESSION_NOT_FOUND',
    cause === undefined ? undefined : { cause },
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function hasCode(error: unknown, code: string): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && error.code === code
}

function hasErrorName(error: unknown, name: string): error is Error {
  return error instanceof Error && error.name === name
}
