import assert from "node:assert/strict";
import { test } from "node:test";
import { commentsIn, countByFile, deleteComments, violations } from "../scripts/comment-ratchet.ts";

const SOURCE = [
	"#!/usr/bin/env node",
	"// leading",
	"const url = 'http://x'; // trailing",
	"const pattern = /\\/\\/x/;",
	"/**",
	" * doc",
	" */",
	"function f(/* inline */ a: string) {",
	"\treturn `//not` + a;",
	"}",
	"",
].join("\n");

test("commentsIn finds line, block and inline comments and skips strings, regexes and templates", () => {
	const found = commentsIn("a.ts", SOURCE);
	assert.deepEqual(
		found.map((comment) => [comment.line, comment.endLine, comment.text]),
		[
			[2, 2, "// leading"],
			[3, 3, "// trailing"],
			[5, 7, "/**\n * doc\n */"],
			[8, 8, "/* inline */"],
		],
	);
});

test("the executable interpreter directive is not a comment", () => {
	const source = "#!/usr/bin/env node\n// removable\nprocess.exitCode = 0;\n";
	assert.equal(
		deleteComments(source, commentsIn("launcher.mjs", source)),
		"#!/usr/bin/env node\nprocess.exitCode = 0;\n",
	);
});

test("commentsIn throws on a file it cannot parse", () => {
	assert.throws(() => commentsIn("a.ts", "const = ;"), /a\.ts/);
});

test("deleteComments removes whole comment lines and trims trailing and inline comments", () => {
	const stripped = deleteComments(SOURCE, commentsIn("a.ts", SOURCE));
	assert.equal(
		stripped,
		[
			"#!/usr/bin/env node",
			"const url = 'http://x';",
			"const pattern = /\\/\\/x/;",
			"function f(a: string) {",
			"\treturn `//not` + a;",
			"}",
			"",
		].join("\n"),
	);
	assert.deepEqual(commentsIn("a.ts", stripped), []);
});

test("deleteComments deletes only the comments it is given", () => {
	const [leading] = commentsIn("a.ts", SOURCE);
	const stripped = deleteComments(SOURCE, [leading!]);
	assert.equal(commentsIn("a.ts", stripped).length, 3);
});

test("deleteComments keeps tokens apart, keeps CRLF endings, and handles a last line with no newline", () => {
	const strip = (source: string) => deleteComments(source, commentsIn("a.ts", source));
	assert.equal(strip("const a = typeof/* x */b;\n"), "const a = typeof b;\n");
	assert.equal(strip("const a = 1; // x\r\n// y\r\nconst b = 2;\r\n"), "const a = 1;\r\nconst b = 2;\r\n");
	assert.equal(strip("const a = 1;\n// last"), "const a = 1;\n");
	assert.equal(strip("const a = 1; /* x */ /* y */\n"), "const a = 1;\n");
});

test("commentsIn reports offsets that slice the source after non-ASCII text", () => {
	const source = "const a = '\u00e9\u{1F600}'; // caf\u00e9\n";
	const [comment] = commentsIn("a.ts", source);
	assert.equal(source.slice(comment!.start, comment!.end), "// caf\u00e9");
	assert.equal(comment!.text, "// caf\u00e9");
	assert.equal(deleteComments(source, [comment!]), "const a = '\u00e9\u{1F600}';\n");
});

test("violations reports a file above its baseline, a new file with comments, and a baseline above the count", () => {
	const counts = countByFile(commentsIn("grew.ts", "// a\n// b\n").concat(commentsIn("new.ts", "// a\n")));
	const problems = violations(
		{ ...counts, "same.ts": 2 },
		{ "grew.ts": 1, "same.ts": 2, "shrunk.ts": 3, "gone.ts": 1 },
	);
	assert.deepEqual(
		problems.map((problem) => problem.split(":")[0]),
		["gone.ts", "grew.ts", "new.ts", "shrunk.ts"],
	);
	assert.match(problems[1]!, /baseline allows 1/);
	assert.match(problems[2]!, /baseline allows 0/);
	assert.match(problems[0]!, /comments:update/);
	assert.match(problems[3]!, /comments:update/);
	assert.deepEqual(violations({ "same.ts": 2 }, { "same.ts": 2 }), []);
});
