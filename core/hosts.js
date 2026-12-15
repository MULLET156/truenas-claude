"use strict";
/**
 * Several TrueNAS boxes ("hosts"), each with a codename (Ryan, 2026-12-02).
 *
 * Claude Desktop's settings form can't add fields on demand, so the extension has fixed
 * slots: host 1 (the original settings) and hosts 2–4 (NAS2_…, NAS3_…, NAS4_…). A slot
 * counts once it has an address. Each host gets its own client: its own pinned
 * certificate, its own API key and its own "Allow changes", so one host's key can never
 * be sent to another.
 *
 * Every tool gets an optional `nas` input (the codename). With one host it's optional;
 * with several, a tool called without it answers with the list of codenames so Claude can
 * ask which one. nas_connection_check without `nas` checks every host.
 */

const { NasError } = require("./truenas");

const SLOTS = [1, 2, 3, 4];
const MAX_HOSTS = SLOTS.length;
const CODENAME = /^[a-z][a-z0-9-]{0,23}$/;
const DEFAULT_FIRST_CODENAME = "office";

const prefix = (slot) => (slot === 1 ? "NAS_" : `NAS${slot}_`);

/**
 * Read the host slots from settings.
 * get(name, fallback) returns a setting's value (unfilled ones already treated as empty).
 * -> { hosts: [{ slot, codename, address, username, apiKey, fingerprint, allowChanges }], problems: [text] }
 */
function readHosts(get) {
  const hosts = [];
  const problems = [];
  const bool = (v) => String(v || "").trim().toLowerCase() === "true";
  for (const slot of SLOTS) {
    const p = prefix(slot);
    const address = get(`${p}ADDRESS`, slot === 1 ? "192.168.1.200" : "").trim();
    if (!address) continue;
    let codename = get(`${p}CODENAME`, slot === 1 ? DEFAULT_FIRST_CODENAME : "").trim().toLowerCase();
    if (!codename) {
      problems.push(`TrueNAS host ${slot} has an address but no codename; give it one in the settings. It's ignored until then.`);
      continue;
    }
    if (!CODENAME.test(codename)) {
      problems.push(`TrueNAS host ${slot}'s codename "${codename}" can only use lowercase letters, digits and dashes (start with a letter, up to 24). It's ignored until then.`);
      continue;
    }
    if (hosts.some((h) => h.codename === codename)) {
      problems.push(`TrueNAS host ${slot} uses the codename "${codename}" like an earlier host. Codenames must differ; host ${slot} is ignored until then.`);
      continue;
    }
    hosts.push({
      slot,
      codename,
      address,
      username: get(`${p}USERNAME`, ""),
      apiKey: get(`${p}API_KEY`, ""),
      fingerprint: get(`${p}CERT_FINGERPRINT`, ""),
      allowChanges: bool(get(`${p}ALLOW_CHANGES`, "false")),
    });
  }
  return { hosts, problems };
}

/**
 * Build the tools for several hosts from the single-host tools.
 * hosts: from readHosts; makeClient(host) -> client; buildTools(client, { allowChanges }) -> tools.
 */
function buildMultiHostTools(hosts, { makeClient, buildTools, problems = [], toolOptions = {} }) {
  const entries = hosts.map((h) => {
    const client = makeClient(h);
    return { host: h, client, tools: Object.fromEntries(buildTools(client, { ...toolOptions, allowChanges: h.allowChanges }).map((t) => [t.name, t])) };
  });
  const codenames = entries.map((e) => e.host.codename);
  // The tool list (names, descriptions, schemas) from a template: the first host, or a placeholder.
  const template = entries.length ? Object.values(entries[0].tools) : buildTools(makeClient({ codename: "none", address: "", allowChanges: false }), { allowChanges: false });
  const several = entries.length > 1;

  const pick = (nas) => {
    const want = String(nas || "").trim().toLowerCase();
    const e = entries.find((x) => x.host.codename === want);
    if (!e) throw new NasError(`There's no TrueNAS called "${nas}". Codenames: ${codenames.join(", ") || "none set up"}.`, { code: "NO_HOST" });
    return e;
  };
  const hostSummary = (e) => ({ nas: e.host.codename, address: e.host.address, allow_changes: e.host.allowChanges });

  return template.map((t) => {
    const nasProp = {
      type: "string",
      description: several
        ? `Which TrueNAS, by codename: ${codenames.join(", ")}. Needed when more than one is set up.`
        : `Which TrueNAS, by codename${codenames.length ? ` (only ${codenames[0]} is set up)` : ""}. Optional.`,
      ...(codenames.length ? { enum: codenames } : {}),
    };
    const inputSchema = { ...t.inputSchema, properties: { nas: nasProp, ...(t.inputSchema.properties || {}) } };
    const description = several ? `${t.description} With several TrueNAS boxes, say which one with nas (${codenames.join(", ")}).` : t.description;
    return {
      ...t,
      description,
      inputSchema,
      run: async (args = {}) => {
        const { nas, ...rest } = args || {};
        if (!entries.length) {
          throw new NasError(`No TrueNAS is set up. Fill in the address, codename and API key in Claude → Settings → Extensions → TrueNAS → Configure.${problems.length ? " " + problems.join(" ") : ""}`, { code: "NO_HOST" });
        }
        if (nas === undefined || nas === null || nas === "") {
          if (!several) return withHost(entries[0], await entries[0].tools[t.name].run(rest));
          if (t.name === "nas_connection_check") {
            const results = [];
            for (const e of entries) {
              try {
                results.push(withHost(e, await e.tools[t.name].run(rest)));
              } catch (err) {
                results.push({ ...hostSummary(e), connected: false, problem: err.message });
              }
            }
            return { hosts: results, ...(problems.length ? { setting_problems: problems } : {}) };
          }
          return {
            needs_nas: true,
            question: `Which TrueNAS? ${codenames.join(" or ")}.`,
            hosts: entries.map(hostSummary),
          };
        }
        const e = pick(nas);
        const result = withHost(e, await e.tools[t.name].run(rest));
        return t.name === "nas_connection_check" && problems.length ? { ...result, setting_problems: problems } : result;
      },
    };
  });

  function withHost(e, result) {
    return result && typeof result === "object" && !Array.isArray(result) ? { nas: e.host.codename, ...result } : { nas: e.host.codename, result };
  }
}

module.exports = { readHosts, buildMultiHostTools, MAX_HOSTS, CODENAME, DEFAULT_FIRST_CODENAME, prefix };
