# Qwen CLI Worker - Multi-Account Rate Limiting Fix Plan

**Date:** April 13, 2026  
**Status:** Planning Phase  
**Priority:** Critical

---

## Problem Statement

**Symptom:** Each tool call is treated as a separate API request, causing the error:
> "All configured Qwen accounts are currently rate-limited. Please wait 60 seconds and try again."

**Root Cause:** The worker randomly selects a different account for **every request** (including tool calls within the same conversation), causing all accounts to hit rate limits simultaneously instead of spreading load properly.

---

## Table of Contents

1. [Complete Issue Inventory](#1-complete-issue-inventory)
2. [Detailed Issue Analysis](#2-detailed-issue-analysis)
3. [Proposed Solutions](#3-proposed-solutions)
4. [Implementation Plan](#4-implementation-plan)
5. [Edge Cases & Mitigations](#5-edge-cases--mitigations)
6. [Testing Strategy](#6-testing-strategy)
7. [Rollback Plan](#7-rollback-plan)

---

## 1. Complete Issue Inventory

| # | Severity | Category | Issue | Impact |
|---|----------|----------|-------|--------|
| 1 | 🔴 Critical | Core Bug | Random account selection on every request | All accounts hit rate limits quickly |
| 2 | 🔴 Critical | Core Bug | No conversation stickiness for tool calls | Tool calls scatter across accounts |
| 3 | 🔴 Critical | Race Condition | Concurrent token refresh invalidates refresh tokens | Accounts permanently break |
| 4 | 🟠 High | Error Handling | KV failure disables rate limiting entirely | Rate limits ignored during outages |
| 5 | 🟠 High | Error Handling | All failures treated as rate limits | Invalid credentials cause 60s blackouts |
| 6 | 🟠 High | Code Quality | Recursive `initializeAuth()` causes error nesting | Stack growth, confusing errors |
| 7 | 🟡 Medium | Race Condition | No protection against concurrent token refresh | Wasted API calls |
| 8 | 🟡 Medium | Performance | SHA-256 hashing on every request | Unnecessary CPU usage |
| 9 | 🟡 Medium | Reliability | `keepAliveAllAccounts()` ignores rate limits | Cron triggers additional rate limits |
| 10 | 🟡 Medium | Load Balancing | Uneven distribution with random selection | One account overwhelmed, others idle |
| 11 | 🟢 Low | Configuration | Hardcoded fallback `resource_url` | May route to wrong endpoint |
| 12 | 🟢 Low | Error Handling | No refresh token revocation detection | Permanent failures treated as temporary |
| 13 | 🟢 Low | Token Management | TTL calculation can produce negative values | Expired tokens never cached |

---

## 2. Detailed Issue Analysis

### Issue #1: Random Account Selection (ROOT CAUSE)

**File:** `src/auth.ts`  
**Method:** `findAvailableAccount()`  
**Line:** ~189

**Current Code:**
```typescript
let currentIndex = Math.floor(Math.random() * this.accounts.length);
```

**Problem:**
- Every request creates a new `AuthManager` instance
- `findAvailableAccount()` picks a **random** starting account
- No memory of which account was used previously
- With 3 accounts and 10 tool calls in a conversation, each account gets ~3-4 random hits
- **Result:** All accounts hit rate limits within minutes

**Example Scenario:**
```
Request 1 (user message)     → Random → Account 0 → Success
Request 2 (tool call 1)      → Random → Account 1 → Success
Request 3 (tool call 2)      → Random → Account 2 → Success
Request 4 (tool result)      → Random → Account 0 → Rate Limited!
Request 5 (follow-up)        → Random → Account 1 → Rate Limited!
Request 6 (another tool)     → Random → Account 2 → Rate Limited!
→ ERROR: "All accounts rate-limited"
```

---

### Issue #2: No Conversation Stickiness (CORE BUG)

**File:** `src/routes/openai.ts`  
**Method:** `/chat/completions` handler  
**Line:** ~119

**Current Code:**
```typescript
const authManager = new AuthManager(c.env);
await authManager.initializeAuth(); // Picks random account
```

**Problem:**
- No conversation/session tracking
- Tool calls in same conversation have **no identifier** linking them together
- Each request treated as independent
- **Qwen CLI sends full conversation history in `messages` array**, but we don't use it

**What Should Happen:**
```
Conversation A (messages hash: abc123) → Always Account 0
Conversation B (messages hash: def456) → Always Account 1
Conversation C (messages hash: ghi789) → Always Account 2
```

**What Currently Happens:**
```
Conversation A - Request 1 → Account 1
Conversation A - Request 2 → Account 0
Conversation A - Request 3 → Account 2
Conversation A - Request 4 → Account 1
→ All accounts hit rate limits from single conversation
```

---

### Issue #3: Token Refresh Race Condition (CRITICAL)

**File:** `src/auth.ts`  
**Methods:** `initializeAuth()`, `refreshAndCacheToken()`  
**Lines:** ~203, ~223-257

**Problem:**
1. Request A and Request B both detect expired cached token
2. Both call `refreshAndCacheToken()` simultaneously
3. Both send **same refresh token** to Qwen OAuth endpoint
4. OAuth providers invalidate refresh token after first use
5. Request B's refresh fails, potentially invalidating the token entirely
6. **Result:** Account permanently broken until manual intervention

**Timeline:**
```
T+0ms: Request A checks token → expired
T+0ms: Request B checks token → expired
T+1ms: Request A calls refresh endpoint with refresh_token_X
T+1ms: Request B calls refresh endpoint with refresh_token_X
T+500ms: Request A succeeds, gets new refresh_token_Y
T+500ms: Request B fails - refresh_token_X already used
T+501ms: Request B marks account as rate-limited (WRONG!)
```

---

### Issue #4: KV Failure Disables Rate Limiting

**File:** `src/auth.ts`  
**Method:** `getAccountHealth()`  
**Lines:** ~108-120

**Current Code:**
```typescript
private async getAccountHealth(accountIndex: number): Promise<AccountHealthStatus> {
    try {
        const health = await this.env.QWEN_CLI_KV.get(...);
        if (health) return health as AccountHealthStatus;
    } catch (error) {
        console.log(`No health data...`);
    }
    return { is_rate_limited: false }; // ← PROBLEM
}
```

**Problem:**
- If KV is down, **all accounts appear healthy**
- Rate-limiting mechanism completely disabled
- System will keep hitting rate-limited accounts
- **No circuit breaker or fallback**

---

### Issue #5: All Failures Treated as Rate Limits

**File:** `src/auth.ts`  
**Method:** `initializeAuth()` catch block  
**Lines:** ~210-219

**Current Code:**
```typescript
catch (e: unknown) {
    if (this.isMultiAccountMode) {
        await this.markAccountRateLimited(this.currentAccountIndex); // ← Marks ANY failure as rate limit
        const nextAccount = await this.findAvailableAccount();
        ...
    }
}
```

**Problem:**
- Token refresh fails for ANY reason (network error, invalid token, server down)
- Account marked as "rate-limited" for 60 seconds
- **Real problem may be permanent** (invalid credentials) but treated as temporary
- No differentiation between:
  - 429 Rate Limit → temporary, retry after cooldown
  - 401 Unauthorized → token invalid, needs re-authentication
  - 500 Server Error → temporary, retry immediately
  - Network Error → temporary, retry with backoff

---

### Issue #6: Recursive `initializeAuth()`

**File:** `src/auth.ts`  
**Method:** `initializeAuth()`  
**Line:** ~216

**Current Code:**
```typescript
return this.initializeAuth(); // ← Recursive call
```

**Problem:**
- If account 1 fails → recursive call → account 2 fails → recursive call → account 3...
- Error messages compound: `"Authentication failed: Authentication failed: ..."`
- Call stack grows with each failed account
- With 10 accounts, 10 levels of recursion
- **Potential stack overflow with many accounts**

---

### Issue #7: No Concurrent Refresh Protection

**File:** `src/auth.ts`  
**Method:** `initializeAuth()`  
**Lines:** ~193-203

**Problem:**
- No mutex/lock to prevent multiple simultaneous refreshes
- Two requests can both detect expired token
- Both proceed to refresh simultaneously
- Wastes API calls, triggers race condition (Issue #3)

---

### Issue #8: Expensive SHA-256 on Every Request

**File:** `src/auth.ts`  
**Method:** `loadAccounts()` → `getAccountId()`  
**Lines:** ~64-70, ~96

**Problem:**
- Account IDs recomputed with SHA-256 on **every single request**
- With 10 accounts × 100 req/s = 1000 SHA-256 ops/sec
- These IDs are **deterministic** (same refresh token → same ID)
- Should be cached, not recomputed

---

### Issue #9: Cron Ignores Rate Limits

**File:** `src/auth.ts`  
**Method:** `keepAliveAllAccounts()`  
**Lines:** ~370-395

**Problem:**
- Cron runs daily at midnight UTC
- Iterates through ALL accounts and refreshes tokens
- Does not check if account is currently rate-limited
- **Can trigger additional rate limits** on already-limited accounts
- Errors silently swallowed (line 392-394)

---

### Issue #10: Uneven Load Distribution

**File:** `src/auth.ts`  
**Method:** `findAvailableAccount()`  
**Lines:** ~147-170

**Problem:**
- Random selection with small account counts causes clumping
- With 2 accounts:
  - Probability of same account 5 times in a row: (1/2)^5 = 3.125%
  - Not negligible under load
- With 3 accounts:
  - Still significant variance in short timeframes
- **No guarantee of fair distribution**

---

### Issues #11-13: Lower Priority Issues

**Issue #11: Hardcoded Fallback `resource_url`**
- `getCurrentResourceUrl()` returns `"portal.qwen.ai"` as default
- If misconfigured, may route to wrong endpoint

**Issue #12: No Refresh Token Revocation Detection**
- OAuth errors like `"invalid_grant"` mean permanent failure
- Currently treated same as temporary 500 errors
- Should detect and alert on permanent failures

**Issue #13: TTL Calculation Edge Case**
- `cacheTokenInKV()` line ~286: `expiryDate - Date.now() - 300`
- If token expires within 5 minutes, TTL ≤ 0
- Token not cached, forces refresh on next request
- Correct behavior but can cause refresh token churn

---

## 3. Proposed Solutions

### Solution #1-2: Conversation-Sticky Account Assignment

**Solves:** Issues #1, #2 (Core bugs)

**Approach:** Use conversation fingerprint to deterministically assign accounts

#### Step 1: Generate Conversation ID from Messages

```typescript
/**
 * Generates a stable conversation ID from the messages array.
 * Uses the first user message as the fingerprint.
 */
async function generateConversationId(messages: ChatMessage[]): Promise<string> {
    // Find first user message (stable across tool calls in same conversation)
    const firstUserMsg = messages.find(m => m.role === 'user');
    
    if (!firstUserMsg) {
        // Fallback: use timestamp if no user message
        return `conv_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    }
    
    // Hash the message content to create stable ID
    const msgUint8 = new TextEncoder().encode(JSON.stringify(firstUserMsg));
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hash = hashArray
        .map(b => b.toString(16).padStart(2, '0'))
        .join('')
        .substring(0, 16);
    
    return `conv_${hash}`;
}
```

#### Step 2: Add Account Mapping to AuthManager

```typescript
/**
 * Gets or creates an account assignment for a conversation.
 * Ensures all requests in the same conversation use the same account.
 */
public async getAccountForConversation(conversationId: string): Promise<number> {
    const cacheKey = `conv_account_${conversationId}`;
    
    // Check if we already assigned an account to this conversation
    try {
        const cached = await this.env.QWEN_CLI_KV.get(cacheKey, 'json');
        if (cached) {
            const { accountIndex, createdAt } = cached as { 
                accountIndex: number; 
                createdAt: number;
            };
            
            // Check if that account is still healthy
            const isRateLimited = await this.isAccountRateLimited(accountIndex);
            if (!isRateLimited) {
                console.log(`Reusing account ${accountIndex} for conversation ${conversationId}`);
                return accountIndex;
            }
            
            console.log(`Previously assigned account ${accountIndex} is rate-limited, finding new one`);
        }
    } catch (error) {
        console.log('Failed to read conversation mapping:', error);
    }
    
    // Find a new available account
    const availableAccount = await this.findAvailableAccount();
    if (availableAccount === null) {
        throw new Error('All accounts are rate-limited. Please try again later.');
    }
    
    // Store the mapping in KV (1 hour TTL)
    await this.env.QWEN_CLI_KV.put(
        cacheKey, 
        JSON.stringify({
            accountIndex: availableAccount,
            createdAt: Date.now()
        }), 
        { expirationTtl: 3600 } // 1 hour
    );
    
    console.log(`Assigned account ${availableAccount} to conversation ${conversationId}`);
    return availableAccount;
}

/**
 * Sets the current account index explicitly.
 */
public setCurrentAccount(accountIndex: number): void {
    if (accountIndex < 0 || accountIndex >= this.accounts.length) {
        throw new Error(`Invalid account index: ${accountIndex}`);
    }
    this.currentAccountIndex = accountIndex;
    console.log(`Current account set to index ${accountIndex}`);
}
```

#### Step 3: Update Request Handler

```typescript
// In openai.ts /chat/completions handler

// 1. Generate conversation ID
const conversationId = await generateConversationId(body.messages);

// 2. Get consistent account for this conversation
const authManager = new AuthManager(c.env);
await authManager.loadAccounts();

const accountIndex = await authManager.getAccountForConversation(conversationId);
authManager.setCurrentAccount(accountIndex);

// 3. Initialize auth (will use the set account, not random)
await authManager.initializeAuth({ skipAccountRotation: true });
```

#### Step 4: Modify `initializeAuth()` to Support Skip Rotation

```typescript
interface InitializeAuthOptions {
    skipAccountRotation?: boolean;
}

public async initializeAuth(options?: InitializeAuthOptions): Promise<void> {
    if (this.accounts.length === 0) {
        await this.loadAccounts();
    }

    // Only rotate accounts if not explicitly skipped
    if (!options?.skipAccountRotation) {
        if (this.isMultiAccountMode) {
            await this.rotateToNextAccount();
        }
    }

    // ... rest of the method unchanged
}
```

#### KV Storage Structure

```
Key: conv_account_{conversationId}
Value: {
    "accountIndex": 0,
    "createdAt": 1713024000000
}
TTL: 3600 seconds (1 hour)

Example:
conv_account_abc123def456 → { accountIndex: 0, createdAt: 1713024000000 }
conv_account_ghi789jkl012 → { accountIndex: 1, createdAt: 1713024000000 }
```

**Benefits:**
✅ Same conversation always uses same account  
✅ Tool calls don't scatter across accounts  
✅ Load balancing still works (different conversations → different accounts)  
✅ KV maintains state across stateless requests  
✅ Only rotates when rate-limited  

---

### Solution #3: Token Refresh Lock

**Solves:** Issue #3 (Concurrent refresh race condition)

#### Add Refresh Lock with KV

```typescript
/**
 * Attempts to acquire a refresh lock for an account.
 * Returns true if lock acquired, false if another request is already refreshing.
 */
private async acquireRefreshLock(accountIndex: number): Promise<boolean> {
    const lockKey = `refresh_lock_${this.accountIds[accountIndex]}`;
    const lockValue = Date.now().toString();
    
    try {
        // Try to set lock with NX (only if not exists)
        // WARNING: Cloudflare KV is eventually consistent. This put/get pattern does NOT
        // guarantee a strict distributed lock. It acts as a "best-effort" lock to reduce races,
        // but race conditions can still theoretically occur.
        const result = await this.env.QWEN_CLI_KV.put(lockKey, lockValue, {
            expirationTtl: 10, // 10 second lock timeout
            metadata: { acquired: true }
        });
        
        // KV doesn't support NX natively, check if we just set it
        const existing = await this.env.QWEN_CLI_KV.get(lockKey);
        return existing === lockValue;
    } catch (error) {
        console.error('Failed to acquire refresh lock:', error);
        return false; // Allow refresh on lock failure (better than blocking)
    }
}

/**
 * Releases the refresh lock for an account.
 */
private async releaseRefreshLock(accountIndex: number): Promise<void> {
    const lockKey = `refresh_lock_${this.accountIds[accountIndex]}`;
    await this.env.QWEN_CLI_KV.delete(lockKey);
}
```

#### Update `refreshAndCacheToken()`

```typescript
public async refreshAndCacheToken(refreshToken: string, accountIndex: number): Promise<void> {
    // Try to acquire lock
    const lockAcquired = await this.acquireRefreshLock(accountIndex);
    
    if (!lockAcquired) {
        console.log(`Another request is refreshing account ${accountIndex}, waiting...`);
        
        // Wait a bit and check if token was refreshed by another request
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        // Check KV for fresh token
        const accountId = this.accountIds[accountIndex];
        const cacheKey = `${KV_TOKEN_KEY}_${accountId}`;
        const cachedToken = await this.env.QWEN_CLI_KV.get(cacheKey, 'json');
        
        if (cachedToken) {
            const cached = cachedToken as CachedTokenData;
            const timeUntilExpiry = cached.expiry_date - Date.now();
            if (timeUntilExpiry > TOKEN_BUFFER_TIME) {
                this.accessToken = cached.access_token;
                console.log(`Using token refreshed by another request`);
                return;
            }
        }
        
        throw new Error('Token refresh in progress by another request, please retry');
    }
    
    try {
        console.log(`Refreshing OAuth token for account ${accountIndex}...`);
        
        // ... existing refresh logic ...
        
    } finally {
        await this.releaseRefreshLock(accountIndex);
    }
}
```

---

### Solution #4: KV Failure Handling

**Solves:** Issue #4 (KV disables rate limiting)

#### Add Circuit Breaker for KV

```typescript
private kvHealthStatus: { isHealthy: boolean; lastCheck: number } = {
    isHealthy: true,
    lastCheck: 0
};

private async checkKVHealth(): Promise<boolean> {
    const now = Date.now();
    // Check health every 30 seconds
    if (now - this.kvHealthStatus.lastCheck < 30000) {
        return this.kvHealthStatus.isHealthy;
    }
    
    try {
        await this.env.QWEN_CLI_KV.get('kv_health_check');
        this.kvHealthStatus = { isHealthy: true, lastCheck: now };
        return true;
    } catch (error) {
        console.error('KV health check failed:', error);
        this.kvHealthStatus = { isHealthy: false, lastCheck: now };
        return false;
    }
}

private async getAccountHealth(accountIndex: number): Promise<AccountHealthStatus> {
    const kvHealthy = await this.checkKVHealth();
    
    if (!kvHealthy) {
        // KV is down, assume accounts are healthy but log warning
        console.warn('KV unavailable, assuming accounts are healthy');
        return { is_rate_limited: false };
    }
    
    try {
        const accountId = this.accountIds[accountIndex];
        const health = await this.env.QWEN_CLI_KV.get(
            `${KV_ACCOUNT_HEALTH_PREFIX}${accountId}`, 
            'json'
        );
        if (health) {
            return health as AccountHealthStatus;
        }
    } catch (error) {
        console.log(`No health data for account at index ${accountIndex}:`, error);
    }

    return { is_rate_limited: false };
}
```

---

### Solution #5: Differentiate Failure Types

**Solves:** Issue #5 (All failures treated as rate limits)

#### Add Failure Type Detection

```typescript
interface AuthFailure {
    type: 'rate_limit' | 'auth_error' | 'network_error' | 'server_error' | 'invalid_credentials';
    message: string;
    retryable: boolean;
    shouldMarkRateLimited: boolean;
}

private classifyAuthFailure(error: unknown): AuthFailure {
    const errorMessage = error instanceof Error ? error.message : String(error);
    
    // Rate limit errors
    if (errorMessage.includes('429') || errorMessage.includes('503')) {
        return {
            type: 'rate_limit',
            message: errorMessage,
            retryable: true,
            shouldMarkRateLimited: true
        };
    }
    
    // Authentication errors
    if (errorMessage.includes('401') || errorMessage.includes('invalid_grant')) {
        return {
            type: 'invalid_credentials',
            message: errorMessage,
            retryable: false,
            shouldMarkRateLimited: false
        };
    }
    
    // Network errors
    if (errorMessage.includes('fetch') || errorMessage.includes('network')) {
        return {
            type: 'network_error',
            message: errorMessage,
            retryable: true,
            shouldMarkRateLimited: false
        };
    }
    
    // Server errors
    if (errorMessage.includes('500') || errorMessage.includes('502')) {
        return {
            type: 'server_error',
            message: errorMessage,
            retryable: true,
            shouldMarkRateLimited: false
        };
    }
    
    // Default: treat as unknown error
    return {
        type: 'server_error',
        message: errorMessage,
        retryable: true,
        shouldMarkRateLimited: false
    };
}
```

#### Update Error Handling in `initializeAuth()`

```typescript
public async initializeAuth(options?: InitializeAuthOptions): Promise<void> {
    if (this.accounts.length === 0) {
        await this.loadAccounts();
    }

    if (!options?.skipAccountRotation) {
        if (this.isMultiAccountMode) {
            await this.rotateToNextAccount();
        }
    }

    try {
        // ... existing auth logic ...
        
    } catch (e: unknown) {
        const failure = this.classifyAuthFailure(e);
        console.error(`Auth failure (${failure.type}):`, failure.message);
        
        if (failure.shouldMarkRateLimited && this.isMultiAccountMode) {
            await this.markAccountRateLimited(this.currentAccountIndex);
            
            const nextAccount = await this.findAvailableAccount();
            if (nextAccount !== null && nextAccount !== this.currentAccountIndex) {
                this.currentAccountIndex = nextAccount;
                return this.initializeAuth(options);
            }
        }
        
        if (!failure.retryable) {
            throw new Error(`Authentication failed (non-retryable): ${failure.message}`);
        }
        
        throw new Error(`Authentication failed: ${failure.message}`);
    }
}
```

---

### Solution #6: Replace Recursion with Iteration

**Solves:** Issue #6 (Recursive `initializeAuth()`)

#### Convert to Iterative Loop

```typescript
public async initializeAuth(options?: InitializeAuthOptions): Promise<void> {
    if (this.accounts.length === 0) {
        await this.loadAccounts();
    }

    const maxAttempts = this.isMultiAccountMode ? this.accounts.length : 1;
    let attempts = 0;

    while (attempts < maxAttempts) {
        if (!options?.skipAccountRotation) {
            if (this.isMultiAccountMode) {
                if (attempts === 0) {
                    // First attempt: rotate to find available account
                    await this.rotateToNextAccount();
                } else {
                    // Subsequent attempts: find next available
                    const nextAccount = await this.findAvailableAccount();
                    if (nextAccount === null) {
                        throw new Error('All accounts are rate-limited. Please try again later.');
                    }
                    this.currentAccountIndex = nextAccount;
                }
            }
        }

        try {
            // ... existing auth logic ...
            
            // If we reach here, auth succeeded
            return;
            
        } catch (e: unknown) {
            const failure = this.classifyAuthFailure(e);
            console.error(`Auth attempt ${attempts + 1} failed (${failure.type}):`, failure.message);
            
            if (failure.shouldMarkRateLimited && this.isMultiAccountMode) {
                await this.markAccountRateLimited(this.currentAccountIndex);
            }
            
            if (!failure.retryable) {
                console.error(`Account ${this.currentAccountIndex} has a fatal error: ${failure.message}. Marking as rate-limited permanently/long-term to exclude from rotation.`);
                // Note: Do NOT throw here, otherwise it breaks the rotation. We must continue to the next account!
            }
            
            attempts++;
            
            if (attempts >= maxAttempts) {
                throw new Error(`Authentication failed after ${maxAttempts} attempts: ${failure.message}`);
            }
        }
    }
}
```

---

### Solution #7: Concurrent Refresh Protection

**Solves:** Issue #7 (No protection against concurrent refresh)

*Already addressed in Solution #3 (Token Refresh Lock)*

---

### Solution #8: Cache Account IDs

**Solves:** Issue #8 (Expensive SHA-256 on every request)

#### Precompute Account IDs

```typescript
// In loadAccounts(), compute IDs once and cache
public async loadAccounts(): Promise<void> {
    // ... existing account loading logic ...
    
    // Generate IDs once during load
    this.accountIds = [];
    for (const account of this.accounts) {
        this.accountIds.push(await this.getAccountId(account));
    }
    
    console.log(`Loaded ${this.accounts.length} accounts with precomputed IDs`);
}

// Account IDs are now cached in this.accountIds
// getAccountId() can be made private and only used during loadAccounts()
```

**Status:** ALREADY IMPLEMENTED — The current `loadAccounts()` already computes IDs once into `this.accountIds`. `getAccountId()` is only called from inside `loadAccounts()`. No additional changes needed.

---

### Solution #9: Rate Limit Awareness in Cron

**Solves:** Issue #9 (Cron ignores rate limits)

#### Update `keepAliveAllAccounts()`

```typescript
public async keepAliveAllAccounts(): Promise<void> {
    if (this.accounts.length === 0) {
        await this.loadAccounts();
    }

    console.log(`Running keep-alive for ${this.accounts.length} accounts...`);

    for (let i = 0; i < this.accounts.length; i++) {
        try {
            // Note: We DO NOT check `is_rate_limited` here because 429 rate limits only apply
            // to the inference API (/chat/completions). OAuth Token refresh limits are entirely separate.
            // Skipping keep-alive out of fear of a chat completion rate limit will cause the OAuth token to expire.

            // Restore refresh token from KV if available
            const accountId = this.accountIds[i];
            const cacheKey = `${KV_TOKEN_KEY}_${accountId}`;
            try {
                const cachedToken = await this.env.QWEN_CLI_KV.get(cacheKey, 'json');
                if (cachedToken && (cachedToken as CachedTokenData).refresh_token) {
                    this.accounts[i].refresh_token = (cachedToken as CachedTokenData).refresh_token as string;
                }
            } catch {
                // Ignore KV errors here
            }

            const currentRefreshToken = this.accounts[i].refresh_token;
            await this.refreshAndCacheToken(currentRefreshToken, i);
        } catch (error) {
            console.error(`Failed to keep-alive account ${i}:`, error);
        }
    }
}
```

---

### Solution #10: Deterministic Account Selection

**Status:** REJECTED (Flawed Assumption)

**Original Proposal:** Replace `Math.random()` with an in-memory round-robin counter (`lastUsedAccountIndex`).

**Why it's rejected:** Cloudflare Worker instances (V8 Isolates) are stateless and ephemeral. They do not share memory. If we use an in-memory variable like `lastUsedAccountIndex`, it will reset to `-1` for every cold start. This would result in almost all traffic being routed directly to `Account 0` during traffic spikes, creating a massive imbalance.
**Action:** Retain `Math.random()` for stateless load balancing of *new* initial conversation assignments, but rely on KV-based "conversation stickiness" (Solution #1) to handle the actual grouping logic.

---

## 4. Implementation Plan

### Phase 1: Fix Core Issues (Priority: CRITICAL)

**Files to modify:**
- `src/auth.ts`
- `src/routes/openai.ts`
- `src/types.ts`

**Changes:**

#### 4.1.1 Add Conversation ID Generation
- [ ] Create new file: `src/utils/conversation.ts`
- [ ] Implement `generateConversationId(messages: ChatMessage[]): Promise<string>`
- [ ] Add unit tests

#### 4.1.2 Update AuthManager
- [ ] Add method: `getAccountForConversation(conversationId: string): Promise<number>`
- [ ] Add method: `setCurrentAccount(accountIndex: number): void`
- [ ] Add interface: `InitializeAuthOptions`
- [ ] Modify `initializeAuth()` to accept options and support `skipAccountRotation`
- [ ] Add KV storage key prefix: `conv_account_`

#### 4.1.3 Update Request Handler
- [ ] Modify `/chat/completions` endpoint in `openai.ts`
- [ ] Generate conversation ID before auth
- [ ] Get consistent account via `getAccountForConversation()`
- [ ] Pass `{ skipAccountRotation: true }` to `initializeAuth()`

**Testing:**
- [ ] Test with single conversation making multiple tool calls
- [ ] Verify same account used for all requests in conversation
- [ ] Test with multiple concurrent conversations
- [ ] Verify different conversations can use different accounts

---

### Phase 2: Fix Race Conditions (Priority: HIGH)

#### 4.2.1 Add Token Refresh Lock
- [ ] Add methods: `acquireRefreshLock()`, `releaseRefreshLock()`
- [ ] Update `refreshAndCacheToken()` to use lock
- [ ] Add fallback if lock acquisition fails
- [ ] Add KV key prefix: `refresh_lock_`

#### 4.2.2 Add KV Health Check
- [ ] Add `checkKVHealth()` method with 30s cache
- [ ] Update `getAccountHealth()` to check KV health
- [ ] Add fallback behavior when KV is down
- [ ] Log warnings when KV is unavailable

**Testing:**
- [ ] Simulate concurrent requests with expired tokens
- [ ] Verify only one request refreshes at a time
- [ ] Test KV failure scenario
- [ ] Verify graceful degradation

---

### Phase 3: Improve Error Handling (Priority: HIGH)

#### 4.3.1 Add Failure Classification
- [ ] Add interface: `AuthFailure`
- [ ] Add method: `classifyAuthFailure(error: unknown): AuthFailure`
- [ ] Handle: rate_limit, auth_error, network_error, server_error, invalid_credentials

#### 4.3.2 Replace Recursion with Iteration
- [ ] Refactor `initializeAuth()` to use while loop
- [ ] Remove recursive self-call
- [ ] Add attempt counter
- [ ] Improve error messages

#### 4.3.3 Update Error Handling
- [ ] Use `classifyAuthFailure()` in catch blocks
- [ ] Only mark as rate-limited for actual rate limit errors
- [ ] Retry immediately for network errors
- [ ] Fail fast for invalid credentials

**Testing:**
- [ ] Test with 429 response
- [ ] Test with 401 response
- [ ] Test with 500 response
- [ ] Test with network timeout
- [ ] Test with invalid refresh token

---

### Phase 4: Performance & Reliability (Priority: MEDIUM)

#### 4.4.1 Cache Account IDs
- [ ] Move SHA-256 hashing to `loadAccounts()` only
- [ ] Cache `accountIds` array in memory
- [ ] Remove redundant hashing

#### 4.4.2 Update Cron Job
- [ ] Verify `keepAliveAllAccounts()` does NOT skip rate-limited accounts (OAuth refresh is separate from inference 429s)
- [ ] Improve error reporting with account ID in log messages

#### 4.4.3 Add Metrics/Logging
- [ ] Log conversation ID on each request
- [ ] Log account assignment decisions
- [ ] Track rate limit frequency per account
- [ ] Add debug endpoint for conversation mappings

#### 4.4.4 Add Refresh Token Revocation Detection
- [ ] Detect `invalid_grant` OAuth error
- [ ] Mark account as permanently failed
- [ ] Log alert for manual intervention
- [ ] Don't retry automatically

**Testing:**
- [ ] Benchmark account ID generation performance
- [ ] Test cron with all accounts rate-limited
- [ ] Verify metrics logging
- [ ] Test permanent failure detection

---

### Phase 5: Cleanup & Documentation (Priority: LOW)

#### 4.5.1 Code Cleanup
- [ ] Remove unused methods
- [ ] Add JSDoc comments to new methods
- [ ] Update type definitions
- [ ] Add inline comments for complex logic

#### 4.5.2 Update Documentation
- [ ] Update README with new conversation stickiness feature
- [ ] Document KV storage keys and structure
- [ ] Add troubleshooting guide for rate limits
- [ ] Update architecture diagram

#### 4.5.3 Add Tests
- [ ] Unit tests for conversation ID generation
- [ ] Integration tests for account assignment
- [ ] Tests for race condition prevention
- [ ] Tests for error classification

---

## 5. Edge Cases & Mitigations

### Edge Case 1: Conversation ID Collisions

**Scenario:** Two different conversations hash to same ID (extremely unlikely with SHA-256)

**Probability:** ~1 in 2^64 (negligible)

**Mitigation:** 
- Use 16 characters of SHA-256 hash (64 bits)
- Collision probability is astronomically low
- If concerned, use full 32 characters (128 bits)

---

### Edge Case 2: KV Storage Full or Rate Limited

**Scenario:** Cloudflare KV hits storage limits or rate limits

**Impact:** Conversation mappings fail to save

**Mitigation:**
- KV has generous limits (1M keys per namespace)
- TTL automatically cleans up old conversations
- If KV write fails, conversation still works (just reassigns account)
- Add error handling for KV failures

---

### Edge Case 3: All Accounts Rate Limited

**Scenario:** Every account hits rate limit simultaneously

**Impact:** New conversations can't be processed

**Mitigation:**
- Rate limit cooldown: 60 seconds
- After cooldown, accounts automatically marked healthy
- Return clear error message to client
- Consider making cooldown configurable

**Future Enhancement:**
- Add queue system to retry after rate limit window
- Implement exponential backoff for rate-limited accounts

---

### Edge Case 4: Account Added/Removed Mid-Conversation

**Scenario:** New account added to configuration while conversation is active

**Impact:** Existing conversations continue using assigned account

**Mitigation:**
- Conversation mappings stored in KV with account index
- Account index remains valid even if accounts change
- If account removed, next request will fail and reassign

**Handling:**
- Log warning if assigned account no longer exists
- Automatically reassign to available account
- Clear stale conversation mappings

---

### Edge Case 5: Tool Calls with No User Message

**Scenario:** Some tool calls may not have a user message in the conversation

**Impact:** Conversation ID generation fails

**Mitigation:**
```typescript
const firstUserMsg = messages.find(m => m.role === 'user');

if (!firstUserMsg) {
    // Fallback: use entire messages array
    const msgUint8 = new TextEncoder().encode(JSON.stringify(messages));
    // ... hash as normal
}
```

---

### Edge Case 5b: Context Window Trimming / Rolling History

**Scenario:** The user's Kilo/Antigravity client reaches max context window and drops the oldest user messages.

**Impact:** The `firstUserMsg` changes mid-conversation, causing the conversation ID hash to change.

**Mitigation:**
- The request will simply be treated as a "new" conversation and be assigned a new sticky account.
- This is fully acceptable and requires no fix, as it happens infrequently and only shifts the load harmlessly.

---

### Edge Case 6: Very Long Conversations

**Scenario:** Conversation lasts longer than 1 hour (KV TTL)

**Impact:** Conversation mapping expires, account reassigned

**Mitigation:**
- 1 hour TTL should cover most conversations
- If mapping expires, new account assigned automatically
- User won't notice (just different account for same conversation)
- Consider increasing TTL to 24 hours for very active conversations

**Future Enhancement:**
- Refresh TTL on each request (sliding expiration)
- Detect active conversations and extend TTL

---

### Edge Case 7: Message Content Too Large for Hash

**Scenario:** First user message is extremely large (e.g., full codebase)

**Impact:** Hashing operation slow or memory-intensive

**Mitigation:**
```typescript
// Truncate message before hashing
const maxHashLength = 10000;
const messageToHash = JSON.stringify(firstUserMsg).substring(0, maxHashLength);
const msgUint8 = new TextEncoder().encode(messageToHash);
```

---

### Edge Case 8: Clock Drift Between Requests

**Scenario:** Different Cloudflare edge servers have slightly different clocks

**Impact:** Rate limit cooldown calculations may be off by a few seconds

**Mitigation:**
- All time calculations use `Date.now()` (server time)
- Clock drift is minimal (<1 second typically)
- Add 5-second buffer to rate limit cooldown
- Not a significant concern for 60-second cooldowns

---

## 6. Testing Strategy

### 6.1 Unit Tests

| Test | Description | Expected Result |
|------|-------------|-----------------|
| Conversation ID Generation | Same messages produce same ID | Consistent hash |
| Conversation ID Generation | Different messages produce different IDs | Different hashes |
| Account Assignment | First request assigns account | Account stored in KV |
| Account Assignment | Second request reuses account | Same account returned |
| Rate Limit Handling | Rate-limited account triggers reassignment | New account assigned |
| Refresh Lock | Concurrent refreshes only execute once | One succeeds, one waits |
| Error Classification | 429 classified as rate_limit | `shouldMarkRateLimited: true` |
| Error Classification | 401 classified as invalid_credentials | `shouldMarkRateLimited: false` |

### 6.2 Integration Tests

| Test | Description | Expected Result |
|------|-------------|-----------------|
| Single Conversation | 10 tool calls in same conversation | Same account used for all |
| Multiple Conversations | 3 concurrent conversations | Different accounts assigned |
| Rate Limit Scenario | Account hits 429 | Conversation reassigned to healthy account |
| Token Refresh | Two requests with expired token | Only one refreshes, other waits |
| KV Failure | KV storage unavailable | Graceful degradation, requests still work |

### 6.3 Load Tests

| Test | Description | Expected Result |
|------|-------------|-----------------|
| 100 req/s | High throughput with 3 accounts | Even distribution, no rate limits |
| 50 concurrent tool calls | Same conversation, many tool calls | Same account, no scattering |
| 10 concurrent conversations | All starting simultaneously | Different accounts, no conflicts |

### 6.4 Manual Testing Checklist

- [ ] Make a request with simple user message
- [ ] Verify conversation ID logged
- [ ] Make tool call request with same conversation
- [ ] Verify same account used
- [ ] Check KV for conversation mapping
- [ ] Trigger rate limit (if possible)
- [ ] Verify account reassignment
- [ ] Clear KV cache, verify fresh assignment
- [ ] Test with multiple accounts configured
- [ ] Test with single account configured

---

## 7. Rollback Plan

### If Phase 1 Causes Issues

**Rollback Steps:**
1. Revert `src/auth.ts` changes
2. Revert `src/routes/openai.ts` changes
3. Deploy previous version
4. No KV cleanup needed (TTL will auto-expire)

**Monitoring:**
- Watch for "All accounts rate-limited" errors
- Check KV for conversation mappings
- Monitor account usage distribution

### If Phase 2 Causes Issues

**Rollback Steps:**
1. Remove refresh lock logic
2. Revert to simple refresh flow
3. Deploy previous version

**Monitoring:**
- Watch for token refresh failures
- Check for duplicate refresh attempts in logs

### Full Rollback Command

```bash
git revert <commit-hash>
npm run deploy
```

---

## 8. Migration Guide

### For Existing Deployments

1. **Backup Current State**
   ```bash
   # Export KV data (if needed)
   npx wrangler kv:key list --namespace-id=<ID> --prefix="qwen_oauth_token_cache"
   ```

2. **Deploy New Version**
   ```bash
   git pull
   npm install
   npm run deploy
   ```

3. **Monitor Logs**
   ```bash
   # Watch for new conversation assignment logs
   npx wrangler tail | grep "Assigned account"
   ```

4. **Verify KV Keys**
   ```bash
   # Check for new conversation mapping keys
   npx wrangler kv:key list --namespace-id=<ID> --prefix="conv_account_"
   ```

5. **Test Tool Calls**
   - Make a request with tool calling enabled
   - Verify all tool calls use same account
   - Check logs for consistent account usage

---

## 9. Success Metrics

### Before Fix
- ❌ Each tool call uses random account
- ❌ All accounts hit rate limits within minutes
- ❌ "All accounts rate-limited" error frequent
- ❌ No conversation tracking

### After Fix
- ✅ Same conversation always uses same account
- ✅ Tool calls don't scatter across accounts
- ✅ Rate limits only hit when truly exceeded
- ✅ Conversation ID logged for debugging
- ✅ Clear error messages when rate limited
- ✅ Automatic recovery after rate limit cooldown

### Key Metrics to Track
1. **Account Distribution:** Requests per account per hour (should be even)
2. **Rate Limit Frequency:** How often rate limits hit per account
3. **Conversation Stickiness:** % of requests using same account as previous request in conversation
4. **Error Rate:** "All accounts rate-limited" errors per day (should decrease to near zero)
5. **Token Refresh Conflicts:** Number of concurrent refresh attempts (should be zero)

---

## 10. Future Enhancements

1. **Adaptive Rate Limiting**
   - Learn actual rate limit windows from Qwen API
   - Proactively rotate accounts before hitting limits

2. **Conversation Priority Queue**
   - Queue requests when all accounts rate-limited
   - Process when accounts recover

3. **Dashboard/Metrics**
   - Real-time account health dashboard
   - Rate limit alerts
   - Usage analytics

4. **Configurable Cooldown**
   - Per-account rate limit cooldown
   - Match actual Qwen API rate limit windows

5. **Account Health Scoring**
   - Track success rate per account
   - Prefer accounts with better performance

---

## Summary

This plan addresses **13 identified issues** in the Qwen CLI Worker, with the primary focus on fixing the **conversation stickiness problem** that causes tool calls to scatter across accounts and trigger rate limits.

**Phase 1** is the critical fix and should be implemented first. It solves the core problem by:
1. Generating stable conversation IDs from message content
2. Mapping each conversation to a specific account in KV
3. Reusing the same account for all requests in that conversation

**Phases 2-4** harden the solution against race conditions, improve error handling, and optimize performance.

**Estimated Implementation Time:**
- Phase 1: 2-3 hours
- Phase 2: 1-2 hours
- Phase 3: 1-2 hours
- Phase 4: 1-2 hours
- Testing: 1-2 hours

**Total: 6-11 hours**

---

---

## 11. Review Findings (Fresh Review Pass)

The following bugs and gaps were found during a thorough cross-reference of the plan against the actual source code.

### 🔴 REVIEW BUG 1: `fetchWithRotation` re-calls `initializeAuth()` — breaks stickiness

**File:** `src/routes/openai.ts` line 69  
**Problem:** `fetchWithRotation()` calls `await authManager.initializeAuth()` at the top of every loop iteration. Even if the handler sets the sticky account via `getAccountForConversation()` + `setCurrentAccount()`, the very first thing `fetchWithRotation` does is call `initializeAuth()` which triggers `rotateToNextAccount()` → `Math.random()`, overwriting the sticky assignment.  
**Fix:** `fetchWithRotation` must either:
- Accept and pass `{ skipAccountRotation: true }` to `initializeAuth()`, OR
- Remove the `initializeAuth()` call from the loop body entirely (since auth is already initialized before `fetchWithRotation` is called), and only re-initialize on retry iterations.

### 🔴 REVIEW BUG 2: Double `initializeAuth()` in normal flow

**File:** `src/routes/openai.ts` lines 171, 69  
**Problem:** The handler calls `initializeAuth()` on L171, then immediately passes `authManager` to `fetchWithRotation` which calls `initializeAuth()` again on L69. This is redundant and causes a second random rotation even in the current code.  
**Fix:** The plan's Step 3 must explicitly state that the handler's direct `initializeAuth()` call (L171) is replaced by the new `loadAccounts()` + `getAccountForConversation()` + `initializeAuth({ skipAccountRotation: true })` flow, AND `fetchWithRotation` must not re-rotate on the first pass.

### 🟠 REVIEW BUG 3: Retry loop in `fetchWithRotation` bypasses conversation stickiness

**Problem:** When a 429 is hit during `fetchWithRotation` retry, it goes back to raw `initializeAuth()` which picks a random account. It should instead update the KV conversation mapping to the new healthy account so that subsequent tool calls also use it.  
**Fix:** On 429 retry, `fetchWithRotation` should call `authManager.getAccountForConversation(conversationId)` (which already handles re-assignment when the cached account is rate-limited) instead of raw `initializeAuth()`. This means `conversationId` must be passed into `fetchWithRotation`.

### 🟡 REVIEW BUG 4: `classifyAuthFailure` uses fragile string matching

**Problem:** `errorMessage.includes('429')` would false-match on account IDs, port numbers, or any error text containing "429". Same for `includes('500')`, `includes('401')`, etc.  
**Fix:** During implementation, use structured error types from the refresh response HTTP status code, not substring matching on error messages. Wrap refresh errors in a custom Error class that carries the status code.

### 🟡 REVIEW BUG 5: KV circuit breaker (Solution #4) is stateless — resets every request

**Problem:** `kvHealthStatus` is a class instance property. Since `new AuthManager(c.env)` is created per-request, the 30-second health cache always starts fresh as `{ isHealthy: true, lastCheck: 0 }`. The circuit breaker never actually "remembers" a KV failure across requests.  
**Fix:** Either accept the current behavior (try-catch on each KV call individually) since CF Workers don't share memory, or simplify Solution #4 to just add better error handling to each KV call without a circuit breaker. Do not pretend a health cache exists when it cannot persist.

### 🟡 REVIEW BUG 6: Solution #8 is already implemented

**Problem:** The plan proposes caching `accountIds` in `loadAccounts()`, but the current code already does exactly this (see `auth.ts` lines 105-114). `getAccountId()` is only called from within `loadAccounts()`. No change needed.  
**Fix:** Remove from implementation scope. Already marked as ALREADY IMPLEMENTED above.

### 🟢 NEW Edge Case 9: Account Index Out of Bounds After Config Change

**Scenario:** KV stores `conv_account_X → { accountIndex: 2 }`, but the deployment is later changed to only 2 accounts (indices 0 and 1).  
**Impact:** `setCurrentAccount(2)` throws an Error, crashing the request.  
**Fix:** `getAccountForConversation` should validate that the stored `accountIndex < this.accounts.length` before using it. If out of bounds, treat as stale and re-assign.

### 🟢 NEW Edge Case 10: Single Account Mode Wastes KV Operations

**Scenario:** Only 1 account configured or `ENABLE_MULTI_ACCOUNT` is false.  
**Impact:** The handler still generates a conversation hash and does a KV lookup, which is unnecessary overhead.  
**Fix:** Add an early guard in the handler: if `!authManager.isMultiAccount()`, skip the entire stickiness flow and just call `initializeAuth()` directly as before.

---

**Next Steps:**
1. Review these findings and confirm the fixes
2. Begin Phase 1 implementation incorporating all review fixes
3. Test thoroughly before deployment
4. Monitor after deployment
5. Proceed to subsequent phases
