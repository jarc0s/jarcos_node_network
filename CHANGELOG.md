# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.9] - 2026-05-08

### Fixed
- Fixed `unhandledRejection` error caused by an orphaned promise in `DeduplicationManager` when a request was rejected.
- Disabled `logRequests` and `logResponses` by default to prevent unintentional exposure of sensitive data in debug mode (Security Fix SBP-005).

## [1.0.0] - 2024-01-01

### Added

#### Core Features
- **ApiClient**: Main client class with full HTTP method support (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS)
- **TypeScript Support**: Complete TypeScript definitions with comprehensive type safety
- **Environment Detection**: Automatic environment detection and configuration

#### Authentication System
- **Token Management**: Automatic access and refresh token handling
- **Storage Options**: Support for localStorage, sessionStorage, memory, and custom storage adapters
- **Auto-refresh**: Configurable automatic token refresh with threshold settings
- **Login/Logout**: Built-in authentication methods
- **JWT Support**: Automatic JWT token parsing and expiration detection

#### Caching System
- **In-memory Cache**: Fast in-memory caching with TTL support
- **Custom Adapters**: Support for custom cache adapters (Redis, etc.)
- **Cache Statistics**: Detailed cache hit/miss statistics
- **Selective Caching**: Per-request cache control options
- **Cache Invalidation**: Pattern-based cache invalidation

#### Retry Logic
- **Exponential Backoff**: Configurable exponential backoff strategy
- **Custom Strategies**: Support for linear, fixed, and custom retry strategies
- **Retry Conditions**: Configurable conditions for when to retry requests
- **Jitter Support**: Optional jitter to prevent thundering herd problems
- **Retry Statistics**: Detailed retry attempt tracking

#### Error Handling
- **Custom Error Classes**: Specific error types for different scenarios
  - `ApiError`: General API errors with detailed context
  - `NetworkError`: Network connectivity issues
  - `AuthError`: Authentication and authorization errors
  - `ValidationError`: Request validation errors
  - `ConfigError`: Configuration errors
  - `CacheError`: Cache operation errors
  - `RetryExhaustedError`: Retry limit exceeded errors
- **Error Codes**: Standardized error codes for consistent error handling
- **Error Context**: Rich error information including request details, timing, and metadata

#### Logging System
- **Configurable Levels**: Support for error, warn, info, debug, and trace levels
- **Multiple Targets**: Console logging with optional custom adapters
- **Request/Response Logging**: Detailed logging of HTTP requests and responses
- **Sensitive Data Protection**: Automatic redaction of sensitive fields
- **Performance Metrics**: Request timing and performance logging

#### Interceptors
- **Request Interceptors**: 
  - Authentication token injection
  - Request validation
  - Custom headers
  - Request metadata tracking
- **Response Interceptors**:
  - Response transformation
  - Cache management
  - Error transformation
  - Rate limit handling

#### Environment Support
- **Multiple Environments**: Built-in configurations for development, staging, production, and test
- **Automatic Detection**: Smart environment detection from NODE_ENV or hostname
- **Custom Configurations**: Support for custom environment configurations
- **Override Support**: Easy configuration overrides per environment

#### Developer Experience
- **Comprehensive Examples**: Real-world usage examples for all features
- **TypeScript IntelliSense**: Full IDE support with type hints and autocompletion
- **Detailed Documentation**: Extensive API documentation and guides
- **Error Messages**: Clear, actionable error messages

### Technical Details

#### Dependencies
- **Axios**: HTTP client library (peer dependency)
- **Zero Runtime Dependencies**: No additional dependencies for minimal bundle size

#### Browser Support
- **Modern Browsers**: Support for ES2020+ browsers
- **Node.js**: Support for Node.js 16+

#### Build System
- **TypeScript Compilation**: ES2020 target with CommonJS output
- **Declaration Files**: Complete .d.ts files for TypeScript support
- **Source Maps**: Full source map support for debugging
- **Tree Shaking**: Optimized for tree shaking to reduce bundle size

#### Testing
- **Jest Setup**: Complete Jest testing configuration
- **Test Utilities**: Helper functions for testing HTTP interactions

### Breaking Changes
- None (initial release)

### Migration Guide
- None (initial release)

---

## [Unreleased]

## [1.1.1] - 2026-12-04

### Added
- `updateConfig()` methods on `AuthManager`, `CacheManager`, `RetryManager`, `DeduplicationManager`, and `Logger` so runtime reconfiguration is possible without rebuilding a client.
- `CacheManager` now accepts an optional `Logger` as its second constructor argument, used to report cache-layer failures.

### Fixed
- `DeduplicationManager` created an `AbortController` but never passed its signal to the request executor, so in-flight deduplicated requests could not actually be cancelled. The signal is now wired through `ApiClient` into the Axios request config, making the deduplication timeout cleanup, `clear()`, and `destroy()` effective at cancelling real HTTP requests.
- The in-memory cache adapter evicted entries in insertion order (FIFO) while being documented as LRU. Access order is now refreshed on `get`/`set`, so eviction is true least-recently-used.
- `CacheManager.has()` swallowed adapter errors silently; failures are now logged through the injected logger (when provided) before returning `false`.
- `ApiClient.updateConfig()` was a partial no-op: a stray `{ baseURL: '' }` merge artifact wiped the base URL whenever the new config omitted it, and the auth, cache, retry, and deduplication managers were never reconfigured (updated default headers and the `enableInterceptors` toggle were also ignored because interceptors were never re-registered). All managers are now updated in place, interceptors are re-registered, and the axios instance defaults are refreshed.

## [1.1.0] - 2026-12-03

### Changed
- Raised the axios peer dependency floor from `^1.15.0` to `^1.22.0` (and updated the dev dependency to match): axios versions `<=1.19.0` are affected by multiple high-severity advisories (prototype pollution, header/credential injection, proxy bypass, ReDoS). Consumers must now provide axios `>=1.22.0`. Dev-only transitive dependencies were also refreshed via `npm audit fix`, bringing `npm audit` to 0 vulnerabilities.

### Fixed
- Fixed a request deadlock when the token refresh endpoint responded with 401: the refresh request itself is now marked (`_isTokenRefreshRequest`) and skipped by the auth response interceptor, so a rejected refresh fails fast with `AuthError` instead of awaiting its own in-flight refresh promise forever.
- Non-retryable failures (e.g. 404, 401, validation errors) are no longer wrapped in `RetryExhaustedError` when retry is enabled — the original error now propagates untouched; `RetryExhaustedError` is reserved for genuine attempt exhaustion. Also removed an unused variable in the retry loop and guarded against `maxAttempts < 1`.
- Refresh and login requests no longer attach the (stale) access token, preventing proactive-refresh cycles from the request interceptor.
- A 401 that persists after a successful token refresh now clears tokens and surfaces `AuthError` (`TOKEN_EXPIRED`) instead of a raw Axios error.
- Library errors (`AuthError`, `ValidationError`, `ConfigError`, `CacheError`, `RetryExhaustedError`) now keep their type and error code when propagated through `ApiClient` requests and the error-transform interceptor, instead of being flattened into a generic `ApiError`.
- Fixed request interceptor ordering and request metadata: Axios executes request interceptors in reverse registration order, which caused the logging interceptor to wipe retry metadata (`retryCount`, `requestId`, `startTime`) on every attempt. The logging interceptor now merges into existing metadata, request interceptors are registered so execution order is validation → headers → auth → retry metadata → logging, and the `X-Request-ID` header, log entries, and error annotations now share a single request ID per logical request. As a result `X-Retry-Attempt` is actually sent on retries and `response.retryAttempt` is populated.
- `DeduplicationManager`'s cleanup interval and `AuthManager`'s proactive refresh timer are now `unref()`'d, so creating a client (or scheduling a token refresh) no longer keeps the Node.js process alive when `destroy()` is never called.

### Planned Features
- WebSocket support
- GraphQL client integration
- Request batching
- Offline request queuing
- React hooks integration
- Metrics and monitoring integration
- Performance optimizations
- Enhanced TypeScript strict mode support

---

**Note**: This project follows [Semantic Versioning](https://semver.org/). The API is considered stable as of version 1.0.0.