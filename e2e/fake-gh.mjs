#!/usr/bin/env node
// Stand-in for the gh CLI. It answers the two read calls lreview makes from the JSON file in FAKE_GH_FIXTURE:
// { "prs": [...gh pr list rows], "details": { "<number>": {...GraphQL pullRequest} } }.
// It fails on any other command, so a test fails when lreview tries to write to GitHub.
import fs from 'node:fs';

const args = process.argv.slice(2);
const file = process.env.FAKE_GH_FIXTURE;
const fixture = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { prs: [], details: {} };

if (args[0] === 'pr' && args[1] === 'list') {
  process.stdout.write(JSON.stringify(fixture.prs));
} else if (args[0] === 'api' && args[1] === 'graphql') {
  const number = args.find((a) => a.startsWith('number=')).slice('number='.length);
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: fixture.details[number] } } }));
} else {
  process.stderr.write(`fake gh: unexpected command: ${args.join(' ')}\n`);
  process.exit(1);
}
