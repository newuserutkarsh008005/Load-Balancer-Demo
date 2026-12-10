const mp = new Map();

const BUCKET_CAPACITY = 200;
const INITIAL_TOKENS = 100;
const REFILL_RATE = 3;
const COST_PER_REQUEST = 1;

function checkStatus(ip) {
    return mp.has(ip);
}

function checkIpStatus(ip) {
    const obj = mp.get(ip);
    const currentTime = Date.now();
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

export function rateLimiter(req, res, next) {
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
