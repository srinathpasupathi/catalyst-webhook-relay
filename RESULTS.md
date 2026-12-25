# Test results

Measured on 25 December 2026 in the Development environment of one Catalyst project, with made-up events.
These are observations from one short session, not guarantees.

| | |
|---|---|
| Data centre | India |
| Functions | `node24` stack (ran v24.22.3), 256 MB |
| Packages | `@zcatalyst/auth` 1.0.1, `@zcatalyst/datastore` 1.0.0 |
| Target | A second function in the same project that checked the signature, recorded each delivery, and answered 200, 302, 410 or 500, or answered late |
| Settings | `MAX_ATTEMPTS` was 2, so that events reached the dead list quickly |

## Receiver

Each request was signed over the exact bytes sent.

| Request | Answer |
|---|---|
| JSON, JSON with a charset, form, plain text, XML, multipart, invalid JSON, 3,000 random bytes, no content type, empty body | `202 {"status":"accepted"}` for each |
| 7,500 bytes | `202 {"status":"accepted"}` |
| 7,501 bytes | `413 {"error":"body_too_large"}` |
| Signed with the second secret in `WEBHOOK_SECRETS` | `202 {"status":"accepted"}` |
| Wrong secret, changed body, timestamp 10 minutes old or 10 minutes ahead, quotes in the id, no headers | `401 {"error":"invalid_signature"}` for each |
| The same event again | `200 {"status":"duplicate"}` |
| The same event 12 times at once | One `202`, eleven `200 {"status":"duplicate"}` |
| `/dead` with no token or a wrong one, `/replay` with no token | `401 {"error":"unauthorized"}` |
| `/replay` with `{"id":"1 OR 1=1"}` | `400 {"error":"bad_id"}` |
| `/replay` with an unknown id | `404 {"error":"not_found"}` |

Two of three bursts met a limit of the platform. With 25 requests at a time, 29 of 100 got this answer before they
reached the function:

```
429 {"status":"failure","data":{"message":"Concurrency limit reached for the feature FUNCTIONS","error_code":"TOO_MANY_REQUESTS"}}
```

With 10 at a time it was 6 of 80 in one burst and 0 of 60 in another. Other tests were running in the same project.
Those events were not stored, so the sender has to send them again.

## Worker

| Test | Result |
|---|---|
| 13 accepted events of different types, target answers 200 | Each delivered once, with a valid signature |
| Three jobs started together, 74 events waiting | Two of the runs shared the work, and each event arrived once |
| All 205 events from the three bursts | 205 deliveries for 205 events |
| Target answers 500 | Tried again in a later run, then on the dead list after 2 tries |
| Target answers 410 | On the dead list after 1 try |
| Target answers 302 | Not followed, counted as a failure |
| Target takes 14 seconds | `timeout`, counted as a failure |
| Same dead event replayed 8 times at once | `202 {"status":"queued"}` each time. The new round started once |
| 20 replays of one dead event started together inside one function, while workers ran. 5 rounds | The event was delivered once in every round |
| A replay write that lands after the delivery, made by hand. 5 rounds | The worker set the event back to `delivered` and sent nothing |
| Schedule of one minute in Job Scheduling | Runs about a minute apart, and they delivered the waiting events |
| Calling the job function's URL without signing in | `403` |

The two rows about 20 replays used the repo's own database and worker code with a stub in place of the HTTP delivery.

## Private targets

The delivery code ran in a job with each of these as the target:

| Target | Result |
|---|---|
| `127.0.0.1`, `2130706433`, `0x7f.1`, `[::1]`, `[::ffff:127.0.0.1]`, `10.0.0.1`, `169.254.169.254`, `localhost` | `blocked_address` |
| Public host names that resolve to `127.0.0.1` and `169.254.169.254` | `blocked_address` |
| A host that does not exist | `network_error` |
| `example.com` and the test function | The request went out |

## Not tested live

- A worker that is stopped halfway, and lost database replies. Local tests cover both.
- A DNS answer that changes between two lookups.
- More than 100 waiting events, the Production environment, and other data centres.
