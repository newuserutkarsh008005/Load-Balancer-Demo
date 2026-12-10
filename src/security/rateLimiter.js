const mp = new Map();

// Rate limiter configuration
const BUCKET_CAPACITY = 200;
const INITIAL_TOKENS = 100;
const REFILL_RATE = 3; // tokens per second
const COST_PER_REQUEST = 1;
const IP_EXPIRY_MS = 60 * 60 * 1000; // 1 hour expiry for inactive IPs

function checkStatus(ip) {
    return mp.has(ip);
}

function checkIpStatus(ip) {
    const obj = mp.get(ip);
    const currentTime = Date.now();

    // Check if IP entry has expired
    if (currentTime - obj.lastRefill > IP_EXPIRY_MS) {
        mp.delete(ip);
        return false; // Allow request after expiry cleanup
    }

    const elapsedSeconds = (currentTime - obj.lastRefill) / 1000;

    let newTokens = obj.token + (elapsedSeconds * REFILL_RATE);
    if (newTokens > BUCKET_CAPACITY) {
        newTokens = BUCKET_CAPACITY;
    }

    obj.lastRefill = currentTime;

    if (newTokens >= COST_PER_REQUEST) {
        obj.token = newTokens - COST_PER_REQUEST;
        return true;
    }

    obj.token = newTokens;
    return false;
}

/**
 * Cleanup expired IP entries from the rate limiter map.
 * Should be called periodically to prevent unbounded memory growth.
 */
function cleanupExpiredEntries() {
    const currentTime = Date.now();
    for (const [ip, obj] of mp.entries()) {
        if (currentTime - obj.lastRefill > IP_EXPIRY_MS) {
            mp.delete(ip);
        }
    }
}

export function rateLimiter(req, res, next) {
    // Periodic cleanup to prevent memory growth
    cleanupExpiredEntries();

    const ip = req.ip || req.socket.remoteAddress || "127.0.0.1";

    if (!checkStatus(ip)) {
        mp.set(ip, {
            token: INITIAL_TOKENS - COST_PER_REQUEST,
            lastRefill: Date.now()
        });
        return next();
    }

    if (checkIpStatus(ip)) {
        return next();
    }

    return res.status(429).json({
        error: "Too Many Requests",
        message: "Rate limit exceeded. Please try again later."
    });
}
