const http_port = process.env.HTTP_PORT || 3001
const http_host = process.env.HTTP_HOST || '127.0.0.1'
const express = require('express')
const cors = require('cors')
const bodyParser = require('body-parser')
const rateLimit = require('express-rate-limit')
const fs = require('fs')

const globalLimiter = rateLimit({
    windowMs: 1000,
    max: 50,
    message: { error: 'too many requests' }
})

// R49: Express 4 does not await route handlers. On Node 24 an unhandled promise
// rejection terminates the process, so every async/promise-returning route must
// have a rejection handler. This wrapper is installed on the app before endpoint
// modules register their routes and converts any failure into a 500 response.
function handleRouteError(err, req, res, next) {
    const message = err && err.message ? err.message : String(err)
    try {
        if (typeof logr !== 'undefined' && logr.error)
            logr.error('HTTP request handler failed: ' + message
                + (err && err.stack ? '\n' + err.stack : ''))
    } catch (e) {}
    if (res && res.headersSent) {
        if (typeof next === 'function') next(err)
        return
    }
    try {
        if (res && typeof res.status === 'function')
            res.status(500).send({ error: 'internal server error' })
        else if (typeof next === 'function')
            next(err)
    } catch (e) {
        try { if (typeof next === 'function') next(err) } catch (e2) {}
    }
}

function asyncHandler(fn) {
    if (typeof fn !== 'function' || fn.length >= 4) return fn
    return function(req, res, next) {
        let result
        try {
            result = fn.call(this, req, res, next)
        } catch (err) {
            handleRouteError(err, req, res, next)
            return
        }
        if (result && typeof result.then === 'function')
            result.then(undefined, err => handleRouteError(err, req, res, next))
        return result
    }
}

function wrapAppRoutes(app) {
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'all', 'use']
    for (const method of methods) {
        if (typeof app[method] !== 'function') continue
        const original = app[method].bind(app)
        app[method] = function(...args) {
            // Preserve Express's app.get('setting') getter overload.
            if (method === 'get' && args.length === 1) return original(...args)
            const wrap = (arg) => Array.isArray(arg)
                ? arg.map(wrap)
                : (typeof arg === 'function' ? asyncHandler(arg) : arg)
            return original(...args.map(wrap))
        }
    }
    return app
}

function errorHandler(err, req, res, next) {
    handleRouteError(err, req, res, next)
}

// Express accepts a hop count (number), a boolean, or a keyword / IP-list
// string; anything else is parsed as an IP by proxy-addr and throws a cryptic
// "invalid IP address" at startup, killing the node before it listens.
// Normalise the common spellings here so e.g. TRUST_PROXY=true fails with a
// clear message instead.
// "Trust every proxy" (express's boolean `true`) is deliberately refused: it
// makes X-Forwarded-For spoofable, which defeats the rate limiting and the
// session address binding that rely on req.ip.
function parseTrustProxy(raw) {
    if (raw === undefined || raw === null) return undefined
    const v = String(raw).trim().toLowerCase()
    if (v === '' || v === '0' || v === 'false' || v === 'no' || v === 'off') return undefined
    if (/^\d+$/.test(v)) return parseInt(v, 10)
    if (v === 'loopback' || v === 'linklocal' || v === 'uniquelocal') return v
    if (v === 'true' || v === 'yes' || v === 'on')
        throw new Error('TRUST_PROXY: refusing \'' + raw + '\' (trusting every proxy makes ' +
            'X-Forwarded-For spoofable); use a hop count (e.g. TRUST_PROXY=1) or loopback|linklocal|uniquelocal')
    return v
}

let http = {
    init: () => {
        let app = express()
        // Only honour X-Forwarded-* when explicitly told the node sits behind a
        // trusted proxy, otherwise req.ip (used for rate limiting and session
        // address binding) would be client-spoofable.
        try {
            const trustProxy = parseTrustProxy(process.env.TRUST_PROXY)
            if (trustProxy !== undefined)
                app.set('trust proxy', trustProxy)
        } catch (error) {
            logr.fatal(error.message)
            process.exit(1)
        }
        app.use(cors({
            origin: process.env.CORS_ORIGIN || false
        }))
        app.use(bodyParser.json({ limit: '1mb' }))
        app.use(globalLimiter)
        // R49: wrap all endpoint handlers, including async functions and
        // promise-returning handlers, before loading the endpoint modules.
        wrapAppRoutes(app)

        // any folder in the /http/ folder is a different api endpoint
        let endpoints = fs.readdirSync(__dirname, { withFileTypes: true })
            .filter(dirent => dirent.isDirectory())
            .map(dirent => dirent.name)
        for (let i = 0; i < endpoints.length; i++)
            try {
                require(__dirname+'/'+endpoints[i]).init(app)
                logr.debug('Initialized API endpoint /'+endpoints[i])
            } catch (error) {
                logr.error('Failed to load API endpoint /'+endpoints[i]+': '+error.message)
            }

        app.use(errorHandler)
        app.listen(http_port, http_host, () => logr.info('Listening http on port: ' + http_port))
    }
}

http.parseTrustProxy = parseTrustProxy
http.asyncHandler = asyncHandler
http.wrapAppRoutes = wrapAppRoutes
http.errorHandler = errorHandler
http.handleRouteError = handleRouteError
module.exports = http
