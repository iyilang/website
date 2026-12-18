import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

/**
 * The learning sequence.
 *
 * Every field below is required except `sources`, and that is the point of this
 * schema: a step in a path has a shape a reader can rely on, so a lesson that
 * cannot state which rule it teaches, which program it is grounded in, how that
 * rule is broken, or what the rule bought, is not a step. It fails the build
 * instead of rendering a page with a hole in it.
 *
 * `order` has no default. A lesson without a position in the sequence is not a
 * lesson, it is a page, and the difference is the whole point of this section:
 * reading three teaches the third because you read the second.
 *
 * `rule` names what the step teaches, in the specification's own identifiers:
 * one or more of the rules SPEC.md's Part I table states, or a section number
 * for a decision that table does not carry, such as `III.1` for errors as union
 * members. Shape is checked here; existence is checked against SPEC.md by
 * scripts/samples.mjs, which reads both.
 *
 * `sample` names the program under samples/iyi the step is grounded in. It is
 * resolved against the tree by scripts/samples.mjs, so a renamed sample fails
 * the build naming the lesson that asked for it, and it is looked up in the
 * wasm record to decide whether the step can offer to run it.
 *
 * `breaks` names the case in records/diagnostics.json whose recorded
 * compiler output the step shows. Existence is checked by src/lib/lessons.ts
 * against that record, so a step cannot claim a diagnostic nobody ran.
 */
const learn = defineCollection({
  loader: glob({ base: "./src/content/learn", pattern: "**/*.{md,mdx}" }),
  schema: z.object({
    title: z.string().min(1),
    // The title a results page and a browser tab show, and the words a reader
    // would type to find the step: the topic, then the language, then the
    // lesson's own title if it fits. `title` is a lesson's heading and it is
    // written to be read after the reader arrived ("Errors you cannot ignore"),
    // which no one searches for. Sixty characters is about what a results page
    // shows before it cuts, and the language's name has to be in it.
    searchTitle: z
      .string()
      .max(60)
      .regex(/\biyi\b/, "searchTitle names the language, as in `Error handling in iyi: ...`"),
    order: z.number().int().positive(),
    summary: z.string().min(1),
    // What a results page prints under the title: the summary, said in the
    // space a results page gives it. Plain text, because no search engine
    // renders the backticks the summary uses for code.
    description: z
      .string()
      .max(155)
      .regex(/^[^`]*$/, "description is plain text: no backticks"),
    rule: z
      .string()
      .regex(
        /^(?:R-\d[a-z]?|[IVX]+\.\d+)(?: (?:R-\d[a-z]?|[IVX]+\.\d+))*$/,
        "rule is one or more space separated identifiers SPEC.md states, such as `R-1`, `R-2b` or `III.1`",
      ),
    sample: z
      .string()
      .regex(
        /^samples\/iyi\/[\w./-]+\.iyi$/,
        "sample is a path to a real program, such as `samples/iyi/hello.iyi`",
      ),
    breaks: z
      .string()
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        "breaks is a case id in records/diagnostics.json, such as `r2b-name-not-imported`",
      ),
    // Files the break exercise has to show beside the rejected program: the two
    // modules that close an import cycle, say. Repository relative paths,
    // resolved through the same listing index every other sample on the site is
    // read from, so a path that is not in the tree fails the build.
    breaksAlso: z.array(z.string().min(1)).optional(),
    // Further recorded rejections of the same rule, shown after the first.
    //
    // A rule is usually broken more than one way, and records/diagnostics.json
    // holds a case per way. A recording nothing renders is dead weight that
    // nobody notices has gone stale, so a step that teaches a rule shows every
    // case recorded under it rather than one. Each id is resolved against the
    // record by src/lib/lessons.ts, and the case carries its own rule, so a
    // step cannot quietly show a rejection that belongs to a different rule.
    breaksMore: z
      .array(
        z
          .string()
          .regex(
            /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
            "each entry is a case id in records/diagnostics.json",
          ),
      )
      .optional(),
    // What the rule bought, in one or two sentences, grounded in the tree. It
    // is a field rather than a closing paragraph because it is the fourth part
    // of every step's shape, and a shape a reader can rely on is one the
    // template renders rather than one the prose remembers.
    bought: z.string().min(1),
    // What the lesson's prose is standing on. The listings and the quoted
    // recordings already print their own file and line numbers, generated, so
    // this is for the passages a lesson leans on without showing. Every path is
    // resolved against the repository by scripts/samples.mjs, so a source that
    // names a file which is not there fails the build. No line numbers here on
    // purpose: a hand-typed number is the one thing this site cannot ship.
    sources: z
      .array(
        z.object({
          file: z.string().min(1),
          note: z.string().min(1),
        }),
      )
      .optional(),
  }),
});

/**
 * The posts: release announcements, and whatever else the project has to say
 * on a date.
 *
 * A post is the one page on this site that is about a moment rather than about
 * the tree as it is, so its shape says which moment. `date` is when it was
 * published and does not move. `release`, where a post announces one, names
 * the release, and it is checked twice: src/lib/posts.ts refuses a release
 * CHANGELOG.md does not state, or a post dated before it, and scripts/notes.mjs
 * reads that release's section out of CHANGELOG.md at its tag, which is what a
 * post quotes through `ReleaseNote`. So the quotations in an announcement are
 * the release's own words and stay its words when the next release comes out.
 *
 * No figure is typed into a post, for the reason none is typed anywhere here:
 * scripts/no-transcription.mjs reads src/content. The figures a release
 * measured are in its notes, with the machines they were measured on.
 */
const blog = defineCollection({
  loader: glob({ base: "./src/content/blog", pattern: "**/*.{md,mdx}" }),
  schema: z.object({
    title: z.string().min(1),
    // What a results page prints under the title, and what the index and the
    // feed say of the post. Plain text, for the reason a lesson's is.
    description: z
      .string()
      .max(155)
      .regex(/^[^`]*$/, "description is plain text: no backticks"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date is the day it was published, as `2026-11-09`"),
    release: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/, "release is a version CHANGELOG.md states, such as `0.21.0`")
      .optional(),
    // Who wrote it, where a post is one person's account rather than the
    // project's. A release post is the project speaking and names nobody; a
    // post written in the first person has to say whose first person it is,
    // on the page and in the structured data, or "I" belongs to the project.
    author: z
      .object({
        name: z.string().min(1),
        url: z.string().url(),
      })
      .optional(),
  }),
});

export const collections = { learn, blog };
