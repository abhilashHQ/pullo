import {
  Aimd,
  Breaker,
  estimateInputTokens,
  isPriced,
  LaneQueue,
  laneFor,
  MAX_TRIES_PER_LANE,
  nextInChain,
  OutputEwma,
  priceCall,
  systemClock,
  UnpricedModelError,
  type Chains,
  type Clock,
  type LaneConfig,
  type PriceTable,
} from '@pullo/gateway-core';
import {
  LLMError,
  type CompletionResponse,
  type FailoverReason,
  type GatewayEvent,
  type GatewayRequest,
  type LLMErrorKind,
  type LLMProvider,
  type Usage,
} from '@pullo/llm';
import { meters } from '@pullo/telemetry';
import type { Ledger, LedgerRow, TenantInfo } from './ledger.ts';

/** The upstream for one model on one lane. Called per try; cache inside if construction is costly. */
export type Upstreams = (lane: LaneConfig, model: string) => LLMProvider;

export type GatewayDeps = {
  lanes: LaneConfig[];
  chains: Chains;
  prices: PriceTable;
  upstreams: Upstreams;
  ledger: Ledger;
  /** Tenant weight and budget, usually `cachedTenants(ledger)`. */
  tenant: (tenantId: string) => Promise<TenantInfo>;
  replica: string;
  clock?: Clock;
  /** Wait before a retried call goes back on its lane, when the upstream gave no Retry-After. */
  backoffMs?: (n: number) => number;
  breaker?: ConstructorParameters<typeof Breaker>[0];
  log?: (line: string) => void;
};

export type CallSummary = {
  lane: string;
  requested: string;
  servedBy: string;
  tries: number;
  failedOver: boolean;
  queueMs: number;
  status: LedgerRow['status'];
};

export type Lane = {
  config: LaneConfig;
  queue: LaneQueue<Call>;
  aimd: Aimd;
  breaker: Breaker;
  output: OutputEwma;
  inflight: number;
  wake?: NodeJS.Timeout | undefined;
};

type Call = {
  req: GatewayRequest;
  weight: number;
  requested: string;
  model: string;
  lane: Lane;
  emit: (event: GatewayEvent) => void;
  signal: AbortSignal;
  inner: AbortController;
  tried: Set<string>;
  triesOnLane: number;
  tries: number;
  failedOver: boolean;
  enqueuedAt: number;
  queueMs: number;
  upstreamMs: number;
  /** The fair-queue charge, in tokens, and the lane it was charged on. */
  charge?: { lane: Lane; tokens: number };
  reservationId?: string;
  reserved: boolean;
  streamed: boolean;
  timer?: NodeJS.Timeout | undefined;
  done: boolean;
  finish: (summary: CallSummary) => void;
};

const keyOf = (provider: string, model: string) => `${provider}/${model}`;
const modelOf = (key: string) => key.slice(key.indexOf('/') + 1);

/** 429 and 503 (and Anthropic's 529) mean the upstream is past its capacity: AIMD cuts the limit by beta. */
const congested = (err: LLMError) =>
  err.kind === 'rate_limit' || err.kind === 'overloaded' || err.status === 503;

/**
 * Failures that say the lane is unhealthy, as opposed to this request being wrong or the lane being
 * busy (rate limits are AIMD's to handle).
 */
const BREAKER_KINDS: ReadonlySet<LLMErrorKind> = new Set([
  'overloaded',
  'server',
  'timeout',
  'network',
  'auth',
]);

/** Requests default to 16k output tokens; the EWMA starts at a quarter of that (ADR 0019). */
const INITIAL_OUTPUT_TOKENS = 4000;
const PROBE_RECHECK_MS = 1000;

const defaultBackoff = (n: number) => Math.min(10_000, 500 * 2 ** (n - 1));

const asLLMError = (err: unknown, provider: string) =>
  err instanceof LLMError
    ? err
    : new LLMError({
        kind: 'unknown',
        provider,
        message: err instanceof Error ? err.message : String(err),
        cause: err,
      });

const promptTokens = (u: Usage) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/**
 * One replica's dispatcher (ADR 0019): a start-time fair queue and an AIMD limit per lane, retries
 * at the head of the tenant's queue, a breaker per lane and failover along the configured chains.
 */
export class Gateway {
  readonly lanes: Lane[];
  readonly #deps: GatewayDeps;
  readonly #clock: Clock;
  readonly #backoff: (n: number) => number;
  readonly #log: (line: string) => void;
  #pending = new Set<Promise<unknown>>();
  /** Reservations of calls still alive on this replica, renewed so the sweep leaves them be. */
  readonly #held = new Set<string>();
  readonly #renewer: NodeJS.Timeout | undefined;

  constructor(deps: GatewayDeps) {
    this.#deps = deps;
    this.#clock = deps.clock ?? systemClock;
    this.#backoff = deps.backoffMs ?? defaultBackoff;
    this.#log = deps.log ?? (() => {});
    // every model a call can be served by must be priced, or its spend would be recorded as $0
    const named = [
      ...Object.entries(deps.chains).flatMap(([k, v]) => [k, ...v]),
      ...deps.lanes.flatMap((l) => (l.models ?? []).map((m) => keyOf(l.provider, m))),
    ];
    for (const key of named) {
      if (!isPriced(deps.prices, key)) throw new UnpricedModelError(key, deps.prices.version);
    }
    this.lanes = deps.lanes.map((config) => ({
      config,
      queue: new LaneQueue<Call>({ clock: this.#clock }),
      aimd: new Aimd({ ceiling: config.ceiling, clock: this.#clock }),
      breaker: new Breaker({ ...deps.breaker, clock: this.#clock }),
      output: new OutputEwma(INITIAL_OUTPUT_TOKENS),
      inflight: 0,
    }));
    const ledger = deps.ledger;
    if (ledger.renew && ledger.renewEveryMs) {
      this.#renewer = setInterval(() => {
        if (this.#held.size === 0) return;
        ledger
          .renew?.([...this.#held])
          .catch((err: unknown) =>
            this.#log(
              `reservation renew failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      }, ledger.renewEveryMs);
      this.#renewer.unref();
    }
  }

  #lane(modelKey: string): Lane | undefined {
    const config = laneFor(this.#deps.lanes, modelKey);
    return config && this.lanes.find((l) => l.config === config);
  }

  /**
   * Runs one call to its final event. Resolves after the final `response` or `error` was emitted
   * and the call was settled; an aborted call resolves without a final event.
   */
  complete(
    req: GatewayRequest,
    emit: (event: GatewayEvent) => void,
    signal: AbortSignal,
  ): Promise<CallSummary> {
    return new Promise((resolve) => {
      const requested = keyOf(req.provider, req.model);
      const inner = new AbortController();
      const call: Call = {
        req,
        weight: 1,
        requested,
        model: requested,
        lane: undefined as unknown as Lane,
        emit,
        signal,
        inner,
        tried: new Set(),
        triesOnLane: 0,
        tries: 0,
        failedOver: false,
        enqueuedAt: this.#clock(),
        queueMs: 0,
        upstreamMs: 0,
        reserved: false,
        streamed: false,
        done: false,
        finish: resolve,
      };
      void this.#admit(call);
    });
  }

  async #admit(call: Call) {
    let info: TenantInfo;
    try {
      info = await this.#deps.tenant(call.req.tenantId);
    } catch (err) {
      this.#fail(call, asLLMError(err, 'gateway'));
      return;
    }
    if (!isPriced(this.#deps.prices, call.requested)) {
      return this.#fail(
        call,
        new LLMError({
          kind: 'bad_request',
          provider: 'gateway',
          message: new UnpricedModelError(call.requested, this.#deps.prices.version).message,
        }),
      );
    }
    call.weight = info.weight;
    if (call.signal.aborted) return this.#track(this.#settle(call, undefined, 'aborted'));
    call.signal.addEventListener('abort', () => this.#abort(call), { once: true });

    const lane = this.#lane(call.requested);
    if (!lane) {
      const next = this.#nextLane(call, call.requested);
      if (!next) {
        return this.#fail(
          call,
          new LLMError({
            kind: 'bad_request',
            provider: 'gateway',
            message: `no lane serves ${call.requested}`,
          }),
        );
      }
      this.#move(call, next.key, next.lane, 'breaker_open');
    } else if (lane.breaker.state === 'open') {
      call.tried.add(call.requested);
      const next = this.#nextLane(call, call.requested);
      if (!next) return this.#fail(call, this.#openError(call.requested));
      this.#move(call, next.key, next.lane, 'breaker_open');
    } else {
      call.lane = lane;
    }
    call.emit({ type: 'queued', lane: call.lane.config.name });
    call.enqueuedAt = this.#clock();
    call.lane.queue.enqueue(call.req.tenantId, call.weight, call);
    this.#pump(call.lane);
  }

  /** The next model in the call's chain with a lane whose breaker isn't open. */
  #nextLane(call: Call, from: string): { key: string; lane: Lane } | undefined {
    call.tried.add(from);
    for (;;) {
      const key = nextInChain(this.#deps.chains, call.requested, call.tried);
      if (!key) return undefined;
      const lane = this.#lane(key);
      if (lane && lane.breaker.state !== 'open') return { key, lane };
      call.tried.add(key);
    }
  }

  #move(call: Call, key: string, lane: Lane, reason: FailoverReason) {
    const from = call.model;
    call.model = key;
    call.lane = lane;
    call.triesOnLane = 0;
    call.failedOver = true;
    meters().gatewayFailovers.add(1, { from, to: key });
    this.#log(`failover ${from} -> ${key} (${reason})`);
    if (call.streamed) {
      call.streamed = false;
      call.emit({ type: 'reset' });
    }
    call.emit({ type: 'failover', from, to: key, reason });
  }

  #openError(key: string) {
    return new LLMError({
      kind: 'overloaded',
      provider: 'gateway',
      message: `the breaker for ${key} is open and its chain is spent`,
    });
  }

  #estimate(call: Call, lane: Lane) {
    return estimateInputTokens(call.req.request) + lane.output.value;
  }

  /** Takes the next call off a lane, charging it there unless it was charged before. */
  #take(lane: Lane): Call | undefined {
    const next = lane.queue.next((c) => this.#estimate(c, lane));
    if (!next) return undefined;
    const call = next.item;
    if (!call.charge) call.charge = { lane, tokens: next.charge * call.weight };
    call.queueMs += this.#clock() - call.enqueuedAt;
    return call;
  }

  #pump(lane: Lane) {
    while (lane.queue.size() > 0) {
      const state = lane.breaker.state;
      if (state === 'open') {
        this.#drainOpen(lane);
        return;
      }
      if (!lane.aimd.canDispatch(lane.inflight)) {
        this.#wakeAt(lane, lane.aimd.pausedUntil);
        return;
      }
      // half-open with its probe out: look again shortly, in case the probe is never answered
      if (!lane.breaker.allow()) {
        this.#wakeAt(lane, this.#clock() + PROBE_RECHECK_MS);
        return;
      }
      const call = this.#take(lane);
      if (!call) return;
      meters().gatewayQueueWait.record((this.#clock() - call.enqueuedAt) / 1000, {
        lane: lane.config.name,
        tenant: call.req.tenantId,
      });
      lane.inflight++;
      this.#track(this.#dispatch(call, lane));
    }
  }

  /** Pumps the lane again at `at`, for a Retry-After pause or a half-open probe. */
  #wakeAt(lane: Lane, at: number) {
    const wait = at - this.#clock();
    if (wait <= 0 || lane.wake) return;
    lane.wake = setTimeout(() => {
      lane.wake = undefined;
      this.#pump(lane);
    }, wait);
  }

  /** Every call queued on a lane whose breaker opened moves along its chain. */
  #drainOpen(lane: Lane) {
    let call;
    while ((call = this.#take(lane))) {
      this.#failover(call, 'breaker_open', this.#openError(call.model));
    }
  }

  #failover(call: Call, reason: FailoverReason, last: LLMError) {
    const next = this.#nextLane(call, call.model);
    if (!next) return this.#fail(call, last);
    this.#move(call, next.key, next.lane, reason);
    this.#requeue(call, next.lane);
  }

  #requeue(call: Call, lane: Lane) {
    call.enqueuedAt = this.#clock();
    lane.queue.requeueHead(call.req.tenantId, call);
    this.#pump(lane);
  }

  async #dispatch(call: Call, lane: Lane) {
    if (!call.reserved) {
      call.reserved = true;
      // every call reserves, even one whose tenant was unlimited when cached: the ledger reads the
      // budget in the same statement, so a budget set since is enforced at once
      const refused = await this.#reserve(call, lane);
      if (refused) {
        // a half-open probe handed out here goes unanswered; the breaker replaces it after openMs
        lane.inflight--;
        this.#pump(lane);
        return this.#fail(call, refused);
      }
      if (call.signal.aborted) {
        lane.inflight--;
        this.#pump(lane);
        return this.#settle(call, undefined, 'aborted');
      }
    }

    call.tries++;
    call.triesOnLane++;
    const upstream = this.#deps.upstreams(lane.config, modelOf(call.model));
    const started = this.#clock();
    let res: CompletionResponse;
    try {
      res = await upstream.complete({
        system: call.req.request.system,
        messages: call.req.request.messages,
        ...(call.req.request.tools ? { tools: call.req.request.tools } : {}),
        ...(call.req.request.maxTokens ? { maxTokens: call.req.request.maxTokens } : {}),
        signal: call.inner.signal,
        onText: (event) => {
          if (call.done) return;
          if (event.type === 'text') call.streamed = true;
          call.emit(event);
        },
      });
    } catch (err) {
      const latency = this.#clock() - started;
      call.upstreamMs += latency;
      lane.inflight--;
      if (call.signal.aborted) {
        this.#pump(lane);
        return this.#settle(call, undefined, 'aborted');
      }
      this.#onError(call, lane, asLLMError(err, lane.config.provider));
      return;
    }
    const latency = this.#clock() - started;
    call.upstreamMs += latency;
    lane.aimd.onSuccess(lane.inflight, latency);
    lane.inflight--;
    lane.breaker.onSuccess();
    lane.output.observe(res.usage.outputTokens);
    this.#pump(lane);
    if (call.signal.aborted) return this.#settle(call, undefined, 'aborted');
    await this.#settle(call, res.usage, 'ok', {
      type: 'response',
      response: res,
      servedBy: call.model,
      queueMs: Math.round(call.queueMs),
    });
  }

  /** Holds the estimated cost against the tenant's budget; the error when it doesn't fit. */
  async #reserve(call: Call, lane: Lane): Promise<LLMError | undefined> {
    const input = estimateInputTokens(call.req.request);
    const estimate = priceCall(this.#deps.prices, call.model, {
      inputTokens: input,
      outputTokens: Math.round(lane.output.value),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    try {
      const held = await this.#deps.ledger.reserve(call.req.tenantId, estimate.microUsd);
      if (held.ok) {
        call.reservationId = held.reservationId;
        this.#held.add(held.reservationId);
        return undefined;
      }
      return new LLMError({
        kind: 'budget_exhausted',
        provider: 'gateway',
        message: `tenant ${call.req.tenantId} is out of today's model budget`,
      });
    } catch (err) {
      return new LLMError({
        kind: 'server',
        provider: 'gateway',
        status: 503,
        message: `the usage ledger is unavailable: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      });
    }
  }

  #onError(call: Call, lane: Lane, error: LLMError) {
    meters().gatewayUpstreamErrors.add(1, { lane: lane.config.name, kind: error.kind });
    if (congested(error)) lane.aimd.onCongestion();
    if (error.retryAfterMs !== undefined) lane.aimd.pauseFor(error.retryAfterMs);
    if (BREAKER_KINDS.has(error.kind)) lane.breaker.onFailure();
    else if (error.retryable) lane.breaker.onSuccess();
    this.#pump(lane);

    if (!error.retryable) return this.#fail(call, error);
    if (lane.breaker.state === 'open') return this.#failover(call, 'breaker_open', error);
    if (call.triesOnLane >= MAX_TRIES_PER_LANE) {
      return this.#failover(call, 'retries_exhausted', error);
    }

    const delayMs = error.retryAfterMs ?? this.#backoff(call.triesOnLane);
    call.emit({
      type: 'retry',
      n: call.triesOnLane,
      of: MAX_TRIES_PER_LANE,
      kind: error.kind,
      ...(error.status ? { status: error.status } : {}),
      delayMs,
    });
    if (call.streamed) {
      call.streamed = false;
      call.emit({ type: 'reset' });
    }
    call.timer = setTimeout(() => {
      call.timer = undefined;
      if (!call.done) this.#requeue(call, call.lane);
    }, delayMs);
  }

  /** The client went away: drop the call from its queue or abort its upstream try. */
  #abort(call: Call) {
    if (call.done) return;
    if (call.timer) {
      clearTimeout(call.timer);
      call.timer = undefined;
      this.#track(this.#settle(call, undefined, 'aborted'));
      return;
    }
    if (call.lane?.queue.remove(call)) {
      this.#track(this.#settle(call, undefined, 'aborted'));
      return;
    }
    // in flight (or still being admitted): the upstream try sees the abort and settles
    call.inner.abort();
  }

  #fail(call: Call, error: LLMError) {
    this.#track(
      this.#settle(call, undefined, 'error', {
        type: 'error',
        kind: error.kind,
        ...(error.status ? { status: error.status } : {}),
        message: error.message,
        retryable: error.retryable,
      }),
    );
  }

  /**
   * Corrects the fair-queue charge, settles the ledger once, then emits the final event (none for
   * an aborted call) and ends the call.
   */
  async #settle(
    call: Call,
    usage: Usage | undefined,
    status: LedgerRow['status'],
    final?: Extract<GatewayEvent, { type: 'response' | 'error' }>,
  ) {
    if (call.done) return;
    call.done = true;
    if (call.reservationId) this.#held.delete(call.reservationId);
    const spent = usage ? promptTokens(usage) + usage.outputTokens : 0;
    if (call.charge) {
      call.charge.lane.queue.settle(call.req.tenantId, call.weight, spent - call.charge.tokens);
    }
    // admission and the constructor guarantee call.model is priced
    const cost = usage ? priceCall(this.#deps.prices, call.model, usage).microUsd : 0;
    if (cost > 0) meters().gatewayCost.add(cost, { tenant: call.req.tenantId });
    if (usage) {
      const tokens = meters().gatewayTokens;
      const tenant = call.req.tenantId;
      tokens.add(usage.inputTokens + usage.cacheWriteTokens, { tenant, direction: 'in' });
      tokens.add(usage.outputTokens, { tenant, direction: 'out' });
      tokens.add(usage.cacheReadTokens, { tenant, direction: 'cached' });
    }
    const row: LedgerRow = {
      tenantId: call.req.tenantId,
      ...(call.req.runId ? { runId: call.req.runId } : {}),
      ...(call.req.attempt !== undefined ? { attempt: call.req.attempt } : {}),
      replica: this.#deps.replica,
      lane: call.lane?.config.name ?? '',
      requested: call.requested,
      served: call.model,
      failedOver: call.failedOver,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.cacheReadTokens ?? 0,
      cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
      costMicroUsd: cost,
      priceVersion: this.#deps.prices.version,
      queueMs: Math.round(call.queueMs),
      upstreamMs: Math.round(call.upstreamMs),
      tries: call.tries,
      status,
    };
    try {
      await this.#deps.ledger.settle(call.reservationId, row);
    } catch (err) {
      this.#log(`ledger settle failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (final) call.emit(final);
    call.finish({
      lane: row.lane,
      requested: row.requested,
      servedBy: row.served,
      tries: row.tries,
      failedOver: row.failedOver,
      queueMs: row.queueMs,
      status,
    });
  }

  #track(p: Promise<unknown>) {
    this.#pending.add(p);
    void p.finally(() => this.#pending.delete(p));
  }

  /** Each lane's live dispatch state, for the bench and operators. */
  laneStates() {
    const now = this.#clock();
    return this.lanes.map((l) => ({
      name: l.config.name,
      limit: l.aimd.limit,
      inflight: l.inflight,
      paused: l.aimd.pausedUntil > now,
      pausedForMs: Math.max(0, l.aimd.pausedUntil - now),
      breaker: l.breaker.state,
      queued: l.queue.size(),
    }));
  }

  /** For shutdown and tests: waits for settlements already started. */
  async idle() {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  close() {
    clearInterval(this.#renewer);
    for (const lane of this.lanes) if (lane.wake) clearTimeout(lane.wake);
  }
}
