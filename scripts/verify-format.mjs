/**
 * Runtime check for the Prettier-based markdown formatting pipeline.
 * Run with: node scripts/verify-format.mjs
 */

import * as prettier from "prettier/standalone";
import * as prettierMarkdown from "prettier/plugins/markdown";

let failures = 0;
function check(name, actual, expected) {
  if (actual === expected) {
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  }
}

async function formatMarkdown(source) {
  return prettier.format(source, { parser: "markdown", plugins: [prettierMarkdown] });
}

// 1. Headings get blank lines around them; # markers keep one space.
check(
  "heading spacing",
  await formatMarkdown("text\n#  Tight heading\nmore\n"),
  "text\n\n# Tight heading\n\nmore\n",
);

// 2. Bullet markers are normalized to "-".
check("bullet normalization", await formatMarkdown("* one\n* two\n"), "- one\n- two\n");

// 3. Runs of blank lines collapse to one.
check(
  "blank-line collapsing",
  await formatMarkdown("a\n\n\n\n\nb\n"),
  "a\n\nb\n",
);

// 4. Fenced code block content is left untouched.
const codeSample = "```\nconst   x   =    1;\n\n\nconst y=2;\n```\n";
check("code block untouched", await formatMarkdown(codeSample), codeSample);

// 5. Already-formatted input is a fixed point (drives "Already formatted").
const tidy = "# Title\n\n- one\n- two\n";
check("already formatted is stable", await formatMarkdown(tidy), tidy);

// 6. Formatting is a pure function: same input, same output.
check(
  "deterministic",
  await formatMarkdown("#a\n\n#b\n"),
  await formatMarkdown("#a\n\n#b\n"),
);

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall format checks passed");
