// Refresh the public Companion APK from the private build release.
//
// The Companion APK builds in Mtman1987/fly-machine-rotator, whose repo
// is private — so its release download URLs answer 404 to everyone who
// is not signed in with access, including every user the download button
// exists for. The public copy lives here in ApolloStation itself
// (release tag "companion-android") — the living repo the app belongs
// to, public, so the download works anonymously, and spacemountain-web's
// download button points here. (First placed on the retired streamweaver
// donor repo on 2026-12-28; MT corrected that the same night — a retired
// repo marked to go away when parity completes is no home for a live
// download — and the copy moved here.)
//
// This script is the whole redeploy road: run it (through the
// apk-public-refresh workflow, which holds the token) and the public
// copy is brought current with the private build release, verified by
// size and sha256 digest. When the public copy already matches, it
// reports that and changes nothing.
//
// Requires GH_TOKEN with access to both repos (the crew's SPMT GitHub
// admin token, sealed as an ApolloStation Actions secret; never printed).

const API = "https://api.github.com";
const UPLOADS = "https://uploads.github.com";
const SOURCE = {
  owner: "Mtman1987",
  repo: "fly-machine-rotator",
  tag: "mountainview-latest",
  asset: "SpaceMountain-Companion.apk",
};
const TARGET = {
  owner: "Mtman1987",
  repo: "ApolloStation",
  tag: "companion-android",
  releaseName: "SpaceMountain Companion — Android APK",
  asset: "SpaceMountain-Companion.apk",
};

const token = process.env.GH_TOKEN;
if (!token) {
  console.error("GH_TOKEN is not set; the refresh cannot run.");
  process.exit(1);
}

async function call(method, url, { accept = "application/vnd.github+json", body, contentType } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept,
      ...(contentType ? { "content-type": contentType } : {}),
      "x-github-api-version": "2022-11-28",
    },
    body,
  });
  return response;
}

async function callJson(method, url, options) {
  const response = await call(method, url, options);
  if (!response.ok) {
    throw new Error(`${method} ${url} failed with status ${response.status}: ${await response.text()}`);
  }
  return response.status === 204 ? null : response.json();
}

const repoPath = (owner, repo) => `${API}/repos/${owner}/${repo}`;

// The private build release and the asset to mirror.
const sourceRelease = await callJson(
  "GET",
  `${repoPath(SOURCE.owner, SOURCE.repo)}/releases/tags/${SOURCE.tag}`,
);
const sourceAsset = sourceRelease.assets.find((asset) => asset.name === SOURCE.asset);
if (!sourceAsset) {
  console.error(`Source asset ${SOURCE.asset} not found on ${SOURCE.repo}@${SOURCE.tag}.`);
  process.exit(1);
}
console.log(
  `source: ${SOURCE.repo}@${SOURCE.tag} ${sourceAsset.name} size=${sourceAsset.size} digest=${sourceAsset.digest}`,
);

// The public release; create it if this is the first refresh.
let targetRelease;
{
  const response = await call(
    "GET",
    `${repoPath(TARGET.owner, TARGET.repo)}/releases/tags/${TARGET.tag}`,
  );
  if (response.status === 404) {
    targetRelease = await callJson("POST", `${repoPath(TARGET.owner, TARGET.repo)}/releases`, {
      contentType: "application/json",
      body: JSON.stringify({
        tag_name: TARGET.tag,
        name: TARGET.releaseName,
        body: "The public download copy of the SpaceMountain Companion Android APK. The build of record lives in the private fly-machine-rotator repo (release mountainview-latest); this release is refreshed from it by ApolloStation's apk-public-refresh workflow, verified by size and sha256 digest.",
      }),
    });
    console.log(`created public release ${TARGET.repo}@${TARGET.tag} (id ${targetRelease.id})`);
  } else if (response.ok) {
    targetRelease = await response.json();
  } else {
    throw new Error(`reading the public release failed with status ${response.status}`);
  }
}

const existing = targetRelease.assets.find((asset) => asset.name === TARGET.asset);
if (existing && existing.size === sourceAsset.size && existing.digest === sourceAsset.digest) {
  console.log("public copy already current (size and digest match); nothing to do.");
  process.exit(0);
}

// Download the build of record through the API (the authenticated road).
const download = await call(
  "GET",
  `${repoPath(SOURCE.owner, SOURCE.repo)}/releases/assets/${sourceAsset.id}`,
  { accept: "application/octet-stream" },
);
if (!download.ok) {
  console.error(`downloading the source asset failed with status ${download.status}`);
  process.exit(1);
}
const bytes = Buffer.from(await download.arrayBuffer());
if (bytes.length !== sourceAsset.size) {
  console.error(`downloaded ${bytes.length} bytes, expected ${sourceAsset.size}; refusing to publish.`);
  process.exit(1);
}
console.log(`downloaded ${bytes.length} bytes from the build release.`);

// Replace the public asset.
if (existing) {
  await callJson("DELETE", `${repoPath(TARGET.owner, TARGET.repo)}/releases/assets/${existing.id}`);
  console.log(`removed the stale public asset (id ${existing.id}).`);
}
const upload = await call(
  "POST",
  `${UPLOADS}/repos/${TARGET.owner}/${TARGET.repo}/releases/${targetRelease.id}/assets?name=${encodeURIComponent(TARGET.asset)}`,
  { body: bytes, contentType: "application/vnd.android.package-archive" },
);
if (!upload.ok) {
  console.error(`uploading the public asset failed with status ${upload.status}: ${await upload.text()}`);
  process.exit(1);
}
const uploaded = await upload.json();
console.log(`uploaded public asset id=${uploaded.id} size=${uploaded.size} digest=${uploaded.digest}`);
if (uploaded.size !== sourceAsset.size || uploaded.digest !== sourceAsset.digest) {
  console.error("the uploaded asset does not match the source by size and digest; the refresh is NOT verified.");
  process.exit(1);
}
console.log("verified: the public copy matches the build of record by size and sha256 digest.");
