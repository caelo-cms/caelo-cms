// SPDX-License-Identifier: MPL-2.0

import type { PluginCapability } from "./index.js";

/** A plugin capability in the Owner's words. */
export interface PluginCapabilityInfo {
  /** What the permission is called. */
  readonly label: string;
  /** What approving it allows (CMS_REQUIREMENTS §14.5). */
  readonly allows: string;
}

/**
 * Every capability in plain language, for the Owner's approval. A `Record`
 * over the enum, so a new capability does not compile without its text.
 */
export const PLUGIN_CAPABILITY_INFO: Readonly<Record<PluginCapability, PluginCapabilityInfo>> = {
  cms_admin: {
    label: "Site content",
    allows: "Read and change your pages, modules and other content through Caelo's own operations.",
  },
  ai_provider: {
    label: "AI calls",
    allows: "Call your AI provider. These calls count towards your AI spend.",
  },
  chat_runner_tools: {
    label: "AI chat tools",
    allows: "Add tools the AI can use in your chats.",
  },
  background_workers: {
    label: "Background jobs",
    allows: "Run scheduled work on its own, without anyone in the admin.",
  },
  change_journal: {
    label: "Change feed",
    allows: "Follow what changes on the site, so it can keep its own data up to date.",
  },
  email: {
    label: "Sending email",
    allows:
      "Send the mails it declares, to the people each one names. It cannot send other text or mail other addresses.",
  },
  head_contributions: {
    label: "Page head and sitemap",
    allows:
      "Name the language versions of your pages in their head and the sitemap, set their og:locale, and choose a default share image from your library.",
  },
  url_slots: {
    label: "Page addresses",
    allows: "Change the shape of your public page addresses, for example with a language prefix.",
  },
  client_assets: {
    label: "Scripts and styles on your pages",
    allows: "Add JavaScript and CSS files to every public page.",
  },
  list_sources: {
    label: "List data",
    allows: "Provide data that modules show as lists.",
  },
  list_types: {
    label: "List types",
    allows: "Define its own kinds of lists.",
  },
  list_resolve: {
    label: "List rendering",
    allows: "Change which entries a list shows when a page renders.",
  },
  companion_skills: {
    label: "AI instructions",
    allows: "Ship instructions that change how the AI behaves in your chats.",
  },
  font_assets: {
    label: "Font library",
    allows: "Read the fonts in your font library.",
  },
  private_files: {
    label: "Private files",
    allows: "Store files of its own. Visitors cannot reach them.",
  },
  image_generation: {
    label: "Image generation",
    allows: "Generate images with your AI provider. These count towards your AI spend.",
  },
  site_media_read: {
    label: "Media library",
    allows: "Read the files in your media library.",
  },
  content_variants: {
    label: "Content variants",
    allows: "Replace what a page shows, for example with a translation.",
  },
  link_resolve: {
    label: "Internal links",
    allows: "Decide where the internal links on a page lead.",
  },
  consent_provider: {
    label: "Visitor consent",
    allows: "Read what every plugin needs consent for and decide how visitors are asked.",
  },
  page_output: {
    label: "What your pages show",
    allows:
      "Receive the text, links and module structure of your staged pages: the changed ones at every Stage, all of them in the background once it is activated or its settings change. If it follows changes, it also receives each change to your pages, modules, shared content and lists as it is made: on the site's draft, and, when it declares that it follows chats, the unfinished work of every chat too.",
  },
  collections: {
    label: "Search index",
    allows:
      "Keep an index of your content in private storage. It goes live with Publish live, and visitors can query it only through the search operations the plugin declares.",
  },
  visitor_ai: {
    label: "Visitor AI",
    allows:
      "Answer visitors' questions with AI on your site, from the pages its search finds. It runs on your visitor-AI key and within the budgets you set; it can only search and read, never change anything.",
  },
  batch_jobs: {
    label: "Long-running tasks",
    allows:
      "Run its own tasks in a separate cloud job, with the permissions it already has and nothing more, for example to index every page at once. Each task runs on the machine size the plugin names (a larger one costs more per minute); Caelo decides when it runs and on how many tasks, after quality checks and the search index.",
  },
  sitemap_entries: {
    label: "News and video sitemaps",
    allows:
      "Name which of your pages are news articles and which show videos, for the news and video sitemaps Caelo writes. Caelo checks every entry; the plugin writes no file.",
  },
  structured_data: {
    label: "Structured data",
    allows:
      "Describe your pages to search engines in their structured data (an article and its authors, a person, a list of articles). Caelo checks every value and writes it; the plugin cannot add other markup.",
  },
  external_data: {
    label: "Data from other websites",
    allows:
      "Have Caelo fetch the public web addresses it names, on the schedule it names, and keep one of its own tables equal to each document. Caelo makes the request and checks the rows; the plugin's code reads the document and never reaches the network.",
  },
};
