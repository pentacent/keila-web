// Fetches the legal documents of Keila Cloud from the latest release of
// pentacent/keila-legal. Runs before `astro dev` and `astro build`.
//
// - Every PDF in the manifest goes to public/legal/, the dated archive copies
//   to public/legal/archive/.
// - The Markdown of the terms and the privacy policy is cleaned up for the web
//   and written to the `legal` content collection as MDX, with email
//   addresses replaced by the Email component.
// - The published part of the manifest goes to src/generated/ so that pages
//   can link related documents with their release titles.
//
// All of these files are build output and ignored by git.
//
// Needs LEGAL_RELEASE_TOKEN with read access to the contents of the repo. In
// CI, a missing token fails the build. Locally, placeholder pages are written
// instead.

import { mkdir, rm, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "pentacent/keila-legal";
const WEB_DOCUMENTS = ["terms", "privacy"];
const WEB_LANGS = ["en", "de"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicLegalDir = path.join(root, "public/legal");
const publicArchiveDir = path.join(publicLegalDir, "archive");
const contentDir = path.join(root, "src/content/legal");
const manifestOutPath = path.join(root, "src/generated/legal-manifest.json");

const token = process.env.LEGAL_RELEASE_TOKEN;
const isCI = ["true", "1"].includes(process.env.CI);

// The pages are written as MDX so that email addresses can use the Email
// component.
const contentPath = (name, lang) => path.join(contentDir, lang, `${name}.mdx`);
// Written by earlier versions of this script; would clash with the MDX file.
const legacyContentPath = (name, lang) =>
  path.join(contentDir, lang, `${name}.md`);

// Asset names are used as file names, so only accept the known shapes.
const ASSET_NAME = /^[a-z0-9-]+(-\d{4}-\d{2}-\d{2})?\.[a-z]{2}\.(pdf|md)$/;

async function main() {
  if (!token) {
    if (isCI) {
      throw new Error(
        "LEGAL_RELEASE_TOKEN is not set. Refusing to build without the legal documents."
      );
    }
    console.warn(
      "[fetch-legal] LEGAL_RELEASE_TOKEN is not set. Using placeholder legal pages. " +
        "Set the token to fetch the released documents."
    );
    await writePlaceholders();
    return;
  }

  const release = await (
    await github(`https://api.github.com/repos/${REPO}/releases/latest`)
  ).json();
  console.log(`[fetch-legal] Using release ${release.tag_name} of ${REPO}`);

  const assets = new Map(release.assets.map((asset) => [asset.name, asset]));
  const download = async (name) => {
    const asset = assets.get(name);
    if (!asset) throw new Error(`Release asset ${name} not found`);
    const response = await github(asset.url, "application/octet-stream");
    return Buffer.from(await response.arrayBuffer());
  };

  const manifest = JSON.parse((await download("manifest.json")).toString());
  const documents = manifest.filter((doc) => !doc.draft);

  for (const doc of documents) {
    for (const file of [doc.pdf, doc.markdown, assetName(doc.archive)]) {
      if (file && !ASSET_NAME.test(file)) {
        throw new Error(`Unexpected file name in manifest: ${file}`);
      }
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(doc.date)) {
      throw new Error(
        `Unexpected date in manifest for ${doc.pdf}: ${doc.date}`
      );
    }
  }

  for (const name of WEB_DOCUMENTS) {
    if (!documents.some((doc) => doc.name === name && doc.lang === "en")) {
      throw new Error(`The release has no published English "${name}"`);
    }
  }

  // Download everything first so that a failed download leaves the previous
  // files in place.
  const files = [];
  const pages = [];
  for (const doc of documents) {
    files.push({
      dir: publicLegalDir,
      name: doc.pdf,
      data: await download(doc.pdf),
    });
    if (doc.archive) {
      const name = assetName(doc.archive);
      files.push({ dir: publicArchiveDir, name, data: await download(name) });
    }
    if (WEB_DOCUMENTS.includes(doc.name) && WEB_LANGS.includes(doc.lang)) {
      const source = (await download(doc.markdown)).toString();
      pages.push({ doc, markdown: toWebMarkdown(source, doc) });
    }
  }

  await rm(publicLegalDir, { recursive: true, force: true });
  for (const name of WEB_DOCUMENTS) {
    for (const lang of WEB_LANGS) {
      await rm(contentPath(name, lang), { force: true });
      await rm(legacyContentPath(name, lang), { force: true });
    }
  }

  for (const file of files) {
    await mkdir(file.dir, { recursive: true });
    await writeFile(path.join(file.dir, file.name), file.data);
  }

  for (const { doc, markdown } of pages) {
    await mkdir(path.dirname(contentPath(doc.name, doc.lang)), {
      recursive: true,
    });
    await writeFile(contentPath(doc.name, doc.lang), markdown);
  }

  await mkdir(path.dirname(manifestOutPath), { recursive: true });
  await writeFile(
    manifestOutPath,
    JSON.stringify(
      {
        release: release.tag_name,
        documents: documents.map(
          ({ name, lang, title, subtitle, date, pdf }) => ({
            name,
            lang,
            title,
            subtitle,
            date,
            pdf,
          })
        ),
      },
      null,
      2
    ) + "\n"
  );

  console.log(
    `[fetch-legal] Wrote ${files.length} PDFs and ${pages.length} pages ` +
      `(${pages.map(({ doc }) => doc.markdown).join(", ")})`
  );
}

async function github(url, accept = "application/vnd.github+json") {
  const response = await fetch(url, {
    headers: {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      "User-Agent": "keila-web-build",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(
      `GitHub request ${url} failed: ${response.status} ${response.statusText}`
    );
  }
  return response;
}

// The manifest lists archive copies as `archive/<file>`; the release asset has
// no folder.
function assetName(manifestPath) {
  return manifestPath && path.posix.basename(manifestPath);
}

// The Markdown is written for the PDF build. Remove the layout markup, make it
// valid MDX with email addresses as Email components, and rewrite the front
// matter for the `legal` collection; leave the text as it is.
function toWebMarkdown(source, doc) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) throw new Error(`${doc.markdown} has no front matter`);
  const frontMatter = parseFrontMatter(match[1]);

  const body = source
    .slice(match[0].length)
    .split("\n")
    // Fenced divs for the column layout, e.g. `::: columns` and `:::`
    .filter((line) => !/^:::\s*(columns|\{[^{}]*\})?\s*$/.test(line))
    // Heading attributes, e.g. `## Heading {.new-page}`
    .map((line) => line.replace(/^(#{1,6}\s.*?)\s*\{[#.][^{}]*\}\s*$/, "$1"))
    .join("\n");
  const mdxBody = withEmailComponents(toMdxSyntax(body));

  const title = frontMatter.title ?? doc.title;
  const lines = ["---", `title: ${JSON.stringify(title)}`];
  if (frontMatter.subtitle) {
    lines.push(`subtitle: ${JSON.stringify(frontMatter.subtitle)}`);
  }
  lines.push(`date: ${doc.date}`, "---", "");

  return lines.join("\n") + mdxBody;
}

// Rewrites the Markdown constructs that MDX does not accept into equivalents
// that render the same. Anything else MDX cannot compile fails the build.
function toMdxSyntax(markdown) {
  return (
    markdown
      // `{` and `}` start expressions in MDX
      .replace(/[{}]/g, (brace) => `\\${brace}`)
      // MDX needs void elements to be closed
      .replace(/<br\s*\/?>/gi, "<br />")
      // MDX has no autolinks
      .replace(/<(https?:\/\/[^\s<>]+)>/g, "[$1]($1)")
  );
}

// Replaces email addresses (plain, `<…>` autolinks and `mailto:` links) with
// the Email component, which keeps them away from scrapers.
function withEmailComponents(mdx) {
  const LOCAL = "[A-Za-z0-9._%+-]+";
  const DOMAIN = "[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+";
  const email = (_match, user, domain) =>
    `<Email user="${user}" domain="${domain}" />`;
  const replaced = mdx
    .replace(
      new RegExp(`\\[[^\\]]*\\]\\(mailto:(${LOCAL})@(${DOMAIN})\\)`, "g"),
      email
    )
    .replace(new RegExp(`<(${LOCAL})@(${DOMAIN})>`, "g"), email)
    .replace(new RegExp(`(?<![\\w.%+-])(${LOCAL})@(${DOMAIN})`, "g"), email);
  return keepComponentsInline(replaced);
}

// MDX treats a component that is alone on its line as a block: it ends the
// paragraph before it, e.g. after the address line `Germany\`. Keep such
// components inline with the same rendering.
function keepComponentsInline(mdx) {
  const lines = mdx.split("\n");
  const result = [];
  for (const line of lines) {
    if (!/^<Email [^>]*\/>$/.test(line.trim())) {
      result.push(line);
      continue;
    }
    const previous = result.at(-1);
    if (previous === undefined || previous.trim() === "") {
      // A paragraph of its own
      result.push(`<p>${line.trim()}</p>`);
    } else if (previous.endsWith("\\")) {
      // Hard line break
      result[result.length - 1] =
        `${previous.slice(0, -1)}<br />${line.trim()}`;
    } else {
      // Soft line break
      result[result.length - 1] = `${previous} ${line.trim()}`;
    }
  }
  return result.join("\n");
}

// The front matter only has flat `key: value` lines.
function parseFrontMatter(text) {
  const data = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([\w-]+):\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    data[match[1]] = value;
  }
  return data;
}

async function writePlaceholders() {
  const titles = {
    terms: { en: "Terms and Conditions", de: "AGB" },
    privacy: { en: "Privacy Policy", de: "Datenschutzerklärung" },
  };
  for (const name of WEB_DOCUMENTS) {
    for (const lang of WEB_LANGS) {
      await rm(legacyContentPath(name, lang), { force: true });
      const file = contentPath(name, lang);
      // Keep documents from an earlier fetch.
      if (await exists(file)) continue;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        [
          "---",
          `title: ${JSON.stringify(`${titles[name][lang]} (placeholder)`)}`,
          "---",
          "",
          "Placeholder. The legal documents are fetched from the latest release of " +
            "pentacent/keila-legal when LEGAL_RELEASE_TOKEN is set.",
          "",
        ].join("\n")
      );
    }
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

main().catch((error) => {
  console.error(`[fetch-legal] ${error.message}`);
  process.exit(1);
});
