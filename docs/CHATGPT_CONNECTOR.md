# The ChatGPT connector: what it serves and how to refresh it

Makdive serves its tools to ChatGPT (and other AI apps) at `/mcp`. An AI app keeps **its own copy** of the tool list, so deploying the website does **not** change what ChatGPT sees until the copy is refreshed.

## Check what the server is serving (no sign-in needed)
```
curl -s https://YOUR-DOMAIN/api/mcp-version
```
It returns `{"toolsetVersion":"<10 characters>","tools":<count>}`. The fingerprint changes whenever a tool is added, removed or renamed. In ChatGPT, the tool `makdive_get_system_capabilities` returns the same `toolsetVersion`: if the two differ, ChatGPT is using an old copy.

## Refresh ChatGPT (in this order, stop when it works)
1. Deploy, then run the `curl` above and note the fingerprint.
2. ChatGPT → Settings → Apps → Makdive → **Refresh**. Open a **new chat** (an open chat keeps the tools it started with).
3. Ask: "Call makdive_get_system_capabilities and tell me the toolsetVersion." It must equal the fingerprint.
4. If it still differs: Settings → Apps → Makdive → **Disconnect**, then connect again and sign in. This fetches the tool list from scratch.
5. Turn on "always allow" for Makdive's tools if you do not want a confirmation before each step.

## The 120 skills
`makdive_get_system_capabilities` lists all 120 skills and how each is available: `tool` (its own tool), `via` (covered by another tool), `automatic` (Makdive does it by itself), `reasoning` (the AI does it from what the tools give it) or `not_built`. The list is in `server/services/mcp/capabilities.ts`, and a test fails if an entry names a tool that is not served.

## Skills the AI creates for itself
- `makdive_define_skill` saves a named chain of existing tools with parameters. It cannot write server code. Steps can only call tools that already exist, as the same signed-in lecturer and with the same checks. A skill cannot create or run skills, and one that releases or shares results refuses to run without the lecturer's approval.
- `makdive_request_capability` records something that cannot be chained, so it can be built properly.
