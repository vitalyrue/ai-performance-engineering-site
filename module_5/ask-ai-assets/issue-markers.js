(() => {
  "use strict";

  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const excerpt = (value, wordLimit = 10) => {
    const words = normalize(value).split(" ").filter(Boolean);
    const short = words.slice(0, wordLimit).join(" ");
    return short.slice(0, 120).trimEnd() + (words.length > wordLimit || short.length > 120 ? "…" : "");
  };
  const field = (body, label) => {
    const lines = String(body || "").split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim() === `## ${label}`);
    if (start < 0) return "";
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (/^##\s/.test(line)) break;
      if (line) return line;
    }
    return "";
  };
  const selectedPassage = (body) => {
    const lines = String(body || "").split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim() === "## Selected passage");
    if (start < 0) return "";
    const end = lines.findIndex((line, index) => index > start &&
      /^## (Paragraph|Page|Section ID|Book|Chapter|Section|Version|System Info)$/.test(line.trim()));
    return normalize(lines.slice(start + 1, end < 0 ? undefined : end).join("\n")).slice(0, 2000);
  };
  const bookPath = (url, book) => {
    if (!/^[A-Za-z0-9_-]+$/.test(book)) return "";
    let parsed;
    try { parsed = new URL(url); } catch { return ""; }
    let path;
    try { path = decodeURIComponent(parsed.pathname).replace(/\\/g, "/"); } catch { return ""; }
    const prefix = `/${book}/`;
    const offset = path.toLowerCase().lastIndexOf(prefix.toLowerCase());
    if (offset < 0) return "";
    return path.slice(offset + prefix.length).replace(/^site\//i, "");
  };
  const issueRecord = (issue, repo, book) => {
    if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || issue.state !== "open") return null;
    const page = field(issue.body, "Page");
    const path = bookPath(page, book);
    if (!path) return null;
    let fragment = "";
    try { fragment = decodeURIComponent(new URL(page).hash.slice(1)); } catch { /* Page still matches. */ }
    const fullSelection = selectedPassage(issue.body);
    return {
      number: issue.number,
      title: normalize(issue.title).slice(0, 160),
      selection: excerpt(fullSelection),
      fullSelection,
      url: `https://github.com/${repo}/issues/${issue.number}`,
      path,
      sectionId: field(issue.body, "Section ID"),
      fragment,
      section: normalize(field(issue.body, "Section")),
    };
  };
  const targetFor = (issue, main, pageDocument) => {
    for (const id of [issue.sectionId, issue.fragment]) {
      if (!/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(id || "") || id === "quarto-document-content") continue;
      const section = pageDocument.getElementById(id);
      if (section && main.contains(section)) return section.closest("section") || section;
    }
    if (issue.section) {
      const headings = main.querySelectorAll("section > h1, section > h2, section > h3, section > h4");
      const matching = [...headings].filter((heading) => normalize(heading.textContent) === issue.section);
      if (matching.length === 1) return matching[0].closest("section");
    }
    return main;
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { field, selectedPassage, bookPath, issueRecord, targetFor };
  }
  if (typeof document === "undefined") return;

  const configNode = document.getElementById("book-ask-ai-config");
  const main = document.querySelector("main.content, main");
  if (!configNode || !main) return;
  let config;
  try { config = JSON.parse(configNode.textContent); } catch { return; }
  const repo = config.reporting?.enabled && config.reporting.repo;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || "")) return;
  const currentPath = bookPath(location.href, config.book);
  if (!currentPath) return;

  const cacheKey = `book-open-issues:v3:${repo}:${config.book}`;
  const cacheLifetime = 5 * 60 * 1000;
  async function openIssues() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(cacheKey));
      if (saved && Date.now() - saved.time < cacheLifetime && Array.isArray(saved.issues)) {
        return saved.issues;
      }
    } catch { /* Storage may be unavailable for local files. */ }

    let next = `https://api.github.com/repos/${repo}/issues?state=open&labels=bugdrop&per_page=100`;
    const issues = [];
    for (let pageNumber = 0; next && pageNumber < 20; pageNumber += 1) {
      const response = await fetch(next, { headers: { Accept: "application/vnd.github+json" } });
      if (!response.ok) throw new Error(`GitHub issues: ${response.status}`);
      const page = await response.json();
      if (!Array.isArray(page)) throw new Error("GitHub issues: unexpected response");
      issues.push(...page.map((issue) => issueRecord(issue, repo, config.book)).filter(Boolean));
      const nextLink = (response.headers.get("Link") || "").split(",")
        .map((part) => part.match(/<([^>]+)>;\s*rel="next"/)).find(Boolean)?.[1];
      if (nextLink && !nextLink.startsWith(`https://api.github.com/repos/${repo}/issues?`)) {
        throw new Error("GitHub issues: unexpected next page");
      }
      next = nextLink || "";
    }
    if (next) throw new Error("GitHub issues: too many pages");
    try { sessionStorage.setItem(cacheKey, JSON.stringify({ time: Date.now(), issues })); } catch { /* Optional cache. */ }
    return issues;
  }

  function matchingRange(block, passage) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const positions = [];
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest(".book-open-issues, .book-open-issues-status, .book-ask-ai-panel, script, style")) continue;
      for (let offset = 0; offset < node.textContent.length; offset += 1) {
        const character = node.textContent[offset];
        if (/\s/.test(character)) {
          if (text && !text.endsWith(" ")) {
            text += " ";
            positions.push({ node, offset });
          }
        } else {
          text += character;
          positions.push({ node, offset });
        }
      }
    }
    const index = text.indexOf(passage);
    if (index < 0) return null;
    const first = positions[index];
    const last = positions[index + passage.length - 1];
    if (!first || !last) return null;
    const range = document.createRange();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
    return { range, block };
  }

  function findPassage(passage, root) {
    const selector = "p, li, td, th, blockquote, pre, figcaption, h1, h2, h3, h4";
    const blocks = root.matches(selector) ? [root, ...root.querySelectorAll(selector)] :
      root.querySelectorAll(selector);
    for (const block of blocks) {
      const match = matchingRange(block, passage);
      if (match) return match;
    }
    return matchingRange(root, passage);
  }

  let highlightTimer;
  let highlightedBlock;
  function clearMatchHighlight() {
    clearTimeout(highlightTimer);
    if (globalThis.CSS?.highlights) CSS.highlights.delete("book-issue-match");
    if (highlightedBlock) highlightedBlock.classList.remove("book-issue-match-fallback");
    highlightedBlock = null;
  }
  function jumpToPassage(issue, target, status) {
    clearMatchHighlight();
    const match = findPassage(issue.fullSelection, target) ||
      (target === main ? null : findPassage(issue.fullSelection, main));
    if (!match) {
      const heading = target === main ? main.querySelector("#title-block-header h1, h1") :
        target.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4");
      (heading || target).scrollIntoView({ block: "center" });
      status.textContent = target === main ? "Selected text no longer found on this page." :
        "Selected text no longer found. Showing the reported section.";
      return;
    }
    status.textContent = "";
    for (let parent = match.range.startContainer.parentElement; parent && main.contains(parent);
      parent = parent.parentElement) {
      if (parent.tagName === "DETAILS") parent.open = true;
    }
    if (globalThis.CSS?.highlights && typeof Highlight === "function") {
      CSS.highlights.set("book-issue-match", new Highlight(match.range));
      highlightTimer = setTimeout(() => CSS.highlights.delete("book-issue-match"), 6000);
    } else {
      highlightedBlock = match.block;
      match.block.classList.add("book-issue-match-fallback");
      highlightTimer = setTimeout(clearMatchHighlight, 6000);
    }
    requestAnimationFrame(() => {
      const rectangle = match.range.getBoundingClientRect();
      window.scrollBy({ top: rectangle.top - Math.min(window.innerHeight * 0.3, 180), behavior: "auto" });
    });
  }

  function showMarker(target, issues) {
    const heading = target === main ? main.querySelector("#title-block-header h1, h1") :
      target.matches("h1, h2, h3, h4") ? target :
        target.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4");
    const marker = document.createElement("details");
    marker.className = "book-open-issues";
    const summary = document.createElement("summary");
    summary.textContent = `${issues.length} open ${issues.length === 1 ? "report" : "reports"}`;
    marker.append(summary);
    const list = document.createElement("ul");
    for (const issue of issues) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = issue.url;
      link.textContent = `#${issue.number}: ${issue.title || "Reading problem"}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.append(link);
      if (issue.selection) {
        const selected = document.createElement("button");
        selected.type = "button";
        selected.className = "book-open-issues-selection";
        selected.textContent = `Selected text: “${issue.selection}”`;
        selected.title = "Find this text on the page";
        const status = document.createElement("span");
        status.className = "book-open-issues-find-status";
        status.setAttribute("role", "status");
        selected.addEventListener("click", () => jumpToPassage(issue, target, status));
        item.append(selected);
        item.append(status);
      }
      list.append(item);
    }
    marker.append(list);
    if (heading) heading.after(marker);
    else main.prepend(marker);
  }

  function showUnavailable() {
    const notice = document.createElement("p");
    notice.className = "book-open-issues-status";
    notice.textContent = "Report status unavailable";
    const heading = main.querySelector("#title-block-header h1, h1");
    if (heading) heading.after(notice);
    else main.prepend(notice);
  }

  openIssues().then((issues) => {
    const groups = new Map();
    for (const issue of issues) {
      if (issue.path !== currentPath) continue;
      const target = targetFor(issue, main, document);
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target).push(issue);
    }
    for (const [target, matches] of groups) showMarker(target, matches);
  }).catch(showUnavailable);
})();
