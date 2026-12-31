# The hosted CKAN MCP server: use, limits and logging

This page covers the hosted copy of this server at `https://ckan-mcp.civicaitools.org/mcp`. It also covers any other hostname the maintainer announces for the same service. The page's commit history dates every change; cite it with the date you read it.

The code is a release of [ondata/ckan-mcp-server](https://github.com/ondata/ckan-mcp-server), the upstream project; [`PIN.md`](PIN.md) records which release and what this copy adds. [`PRIVACY.md`](PRIVACY.md) in this repository is the upstream's page. It covers the upstream's software and the upstream's own public service, not this copy.

## Who runs it

The maintainer of this repository ([github.com/npstorey](https://github.com/npstorey)) runs it as a personal project. No company or public body runs, endorses or funds it. The upstream project does not run it. It needs no account and no authentication.

## What it does with your requests

The server sends each tool call, and each read of a `ckan://` resource, to the CKAN portal the call names. It returns what the portal answers, reformatted and sometimes shortened. The portal receives your call's search terms and other arguments. It sees the server's address, not yours.

- **Some calls also go elsewhere.** When a dataset's download links point to other portals on the list below, `ckan_list_resources` can ask those portals whether they hold the files as tables, for at most 10 files in one call. `ckan_find_portals` reads the portal list at `datashades.info`. The two quality tools ask the portal `dati.gov.it` for the dataset, then ask `data.europa.eu` for its quality record. `sparql_query` sends your query to the SPARQL endpoint you name.
- **It paces itself.** The server sends one portal at most 10 CKAN requests in a burst, then 5 a second, for all callers together. A CKAN request that would wait more than 5 seconds for its turn fails with a message that says so.
- **How it names itself.** Its CKAN requests carry the `User-Agent` of a Chrome browser, because some portals refuse other clients. If a portal answers with the challenge page of the Anubis bot check, and without an HTTP error, the server asks once more as `CKAN-MCP-Server/1.0`.

## Which hosts it can reach

- **The list.** A call can name a CKAN portal or SPARQL endpoint only on a host in [`scripts/allowed-domains.txt`](scripts/allowed-domains.txt). A call that names any other host is refused, and nothing is sent to that host. A SPARQL endpoint must also use HTTPS.
- **Three more CKAN hosts.** Calls that name `dati.gov.it`, `opendata.swiss` or `govdata.de` go to `www.dati.gov.it`, `ckan.opendata.swiss` or `ckan.govdata.de`, where those portals keep their API.
- **Two fixed hosts.** `datashades.info` and `data.europa.eu`, for the tools named above.
- **Redirects.** The server follows a redirect only to a host on the list.

## What it logs

The server's own code writes a log line for each CKAN request. On this copy, the start command replaces that line before it reaches the log. The rules live in [`scripts/start-hosted.mjs`](scripts/start-hosted.mjs) and are tested in [`scripts/start-hosted.test.mjs`](scripts/start-hosted.test.mjs).

**Logged:**

- **At each start:** the address and port the server listens on, the number of hosts on the list and the list file's checksum, any security warning about the server's settings, and the reason if the start fails.
- **In place of any other line the server writes:** the fixed line `[start-hosted] 1 log write withheld`. It holds nothing of the line it replaces. It shows that the server wrote something, not what.
- **At a crash:** the fixed line `[start-hosted] fatal error withheld; exiting`. If the process runs out of memory, the runtime prints its own report, which the start command cannot replace.

**Never logged by the server:**

- your question, query, search phrase or any other argument;
- which tool or portal you called;
- a portal's answer or its error text;
- your client's name, or any request header;
- your network address;
- a request refused by a limit below;
- the key described under the limits below.

The hosting provider and its network edge keep their own request logs, under their own policies, and those can include addresses.

## What it keeps in memory

The server keeps CKAN portals' answers in its memory for a short time. The same request from any caller in that time can be answered from the kept copy, without asking the portal again.

| Answer | Kept for |
|---|---|
| DataStore rows | 1 minute |
| A portal's status | 1 hour |
| Any other CKAN answer | 5 minutes |
| The portal list from `datashades.info` | 6 hours; up to 7 days if that site stops answering |

- **What is in it.** An answer can repeat the query that produced it. The kept copy is stored without the address of the caller who asked.
- **Its size.** At most 500 answers, none longer than 1,048,576 characters.
- **What is not kept.** Answers from SPARQL endpoints and from `data.europa.eu`.
- **Notes about portals.** The server also remembers how some portals behave, such as whether one publishes a description of its dataset fields.

Nothing is written to disk, and a restart clears all of it.

## Limits for each caller

**Status: switched on since 2026-12-25 (UTC).** The limits in the table below apply to every request to `/mcp` that does not carry the key described below.

A caller is a network address, as the host's network edge reports it. An IPv6 address counts by its /64.

| Limit | Number |
|---|---|
| MCP requests a minute | 60 |
| of which `tools/call` a minute | 30 |
| MCP requests a day | 1,500 |
| Requests in flight at once | 4 |

- **Windows.** A minute starts at your first request in it. A day starts at your first request in it and lasts 24 hours.
- **What counts as a request.** Each MCP message counts once, and each message in a batch counts. A request to `/mcp` with no message the server can read counts as one. A `POST` holds one in-flight place, whatever it carries, from when its body has arrived until its response ends or you disconnect.
- **Over a limit.** The server answers HTTP `429` with a `Retry-After` header in seconds. The body is a JSON-RPC error (code `-32000`) whose message states the limit and links this page. A refused request is not counted.
- **The key.** A request that carries the operator's key is outside the limits in the table. The key is for the project's own demo site, [civicaitools.org](https://civicaitools.org).
- **Long lists.** The arrays in one request can hold at most 1,000 items in total, across all its messages. Past that, the server answers HTTP `400` with a JSON-RPC error (code `-32602`) that states this limit and links this page. This holds with the key too. Without the key, the refused request still counts toward the limits in the table.
- **Your address.** It is held in memory only, to count your requests. It is dropped after the day it was counted in has ended, or at a restart, which clears every count.

## Sessions

There are none. The server gives out no session id and each request stands alone, so there is nothing to close. The endpoint takes `POST` only and offers no event stream to subscribe to.

## Cross-origin requests

The server sends no cross-origin (CORS) headers, so a script on another site's page cannot read its answers from a browser.

## Fair use

- **What it is for.** Exploring and querying public open data from an AI client or an MCP tool.
- **What it is not for.** Bulk downloads, mirroring a portal, or load testing. For heavy or automated use, run your own copy; the upstream's [README](README.md) shows how (`npx` or Docker).
- **Back off.** Honour `Retry-After`.

## No guarantee of service

The service is offered as it is, with no guarantee of availability, speed, correctness or continuity. It can change, become more limited, or stop without notice. Data comes from the portals as they publish it. Check anything that matters at the portal itself.
