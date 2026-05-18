<div align="center">
  <img src="./build/icon_v2.ico" height="95" alt="PaperMind Logo" />
  <br />
  <h2>PaperMind</h2>

<strong>An academic paper management fork built around Ask, RAG, and evidence-grounded research workflows.</strong>
<br />
<sub>From paper collection to semantic retrieval, citation tracing, and source-backed answering.</sub>
<br />
<br />

<img src="https://img.shields.io/badge/PaperMind-v4.1.0-0f766e?style=for-the-badge&labelColor=111827" />
<img src="https://img.shields.io/badge/Ask%20%2B%20RAG-Research%20Workflow-7c3aed?style=for-the-badge&labelColor=111827" />
<img src="https://img.shields.io/badge/PGlite%20%2B%20pgvector-Semantic%20Indexing-16a34a?style=for-the-badge&labelColor=111827" />
<img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-374151?style=for-the-badge&labelColor=111827" />
<img src="https://img.shields.io/badge/license-GPL--3.0-1d4ed8?style=for-the-badge&labelColor=111827" />
<img src="https://img.shields.io/badge/upstream-Paperlib-64748b?style=for-the-badge&labelColor=111827" />
</div>

## Project Positioning

This repository is a **fork based on Paperlib**.

PaperMind extends Paperlib into a more research-oriented paper management tool, with a stronger focus on **Ask + RAG workflows**, **local semantic retrieval**, and **evidence-grounded citation interaction**.

I am an undergraduate student who uses Paperlib heavily in daily research reading and writing. Based on that workflow, I added a set of features aimed at making paper questioning, answer verification, and source backtracking faster, more reliable, and more natural.

## What I Added

- Embedding-based local vector database and semantic retrieval workflow powered by **PGlite + pgvector**.
- Ask-mode citation source markers in generated answers.
- Hoverable citation markers for viewing citation-specific evidence excerpts.
- Improved evidence mapping chain to reduce repeated, weak, or irrelevant quote reuse.
- Full-text chunked embedding with pooled document vectors for better long-paper semantic coverage.
- Query-aware evidence excerpt assembly for Ask answers, improving metric/value retrieval (for example PSNR/SSIM) from full paper context.
- Section-aware semantic chunks that preserve PDF section context during embedding and retrieval.
- Source-backed PDF evidence viewer for jumping from Ask/Quickpaste citations to the original evidence page and matched text.
- **Experiment Compare** for selected papers: extract full-text experiment tables, align shared datasets and metrics, and compare proposed methods against their baselines.
- Quickpaste Compare mode with paper-style comparison tables, retained paper context, and LaTeX table export.
- Personalized **arXiv recommendation** workflow: subscribe to research keywords, fetch related recent papers, score relevance, cache results, and add matched papers to the local library.
- Interactive **paper knowledge graph** for exploring paper, author, topic, year, and semantic neighborhood relationships from the local library.
- Embedded PDF reader inside the main PaperMind workspace, with evidence-page opening, search highlighting, zoom controls, and reader back/forward navigation.
- Double-click citation markers to open the corresponding source PDF evidence directly.
- One-click answer copy with success-check interaction.
- Quickpaste Ask layout, height, and footer interaction refinements.

## Recent Fork Work

This branch currently contains three fork-specific commits on top of upstream:

- `f2f94a4` **Section-aware semantic chunks and PDF evidence viewer**
  - Added section metadata to semantic chunks so retrieval can keep title/section context instead of treating long papers as flat text.
  - Improved Ask evidence assembly so answers can surface more precise source excerpts, especially for metric-heavy questions.
  - Added a lightweight PDF evidence viewer and connected Quickpaste evidence sources to source-page opening.

- `4e2404f` **Windows and runtime robustness**
  - Updated Windows app identity, Beta naming, packaged icon resources, and tray/window titles to use the PaperMind product identity.
  - Added safer global shortcut registration with normalization and logging.
  - Added utility-process spawn/stdout/stderr/exit logging, plus dynamic loading for native/vector database dependencies to make packaging more reliable.

- `f905aa2` **Embedded PDF reader navigation**
  - Moved evidence/PDF opening into the main PaperMind window through a dedicated viewer open request flow.
  - Added reader history, sidebar back/forward buttons, mouse side-button navigation, keyboard navigation, and zoom controls.
  - Simplified the PDF viewer page into an embedded reading surface with page, search, and zoom parameters.

## Screenshots

<p align="center">
  <img src="./assets/Bookshelf.png" alt="Bookshelf" width="800">
</p>

<p align="center">
  <img src="./assets/Papermind_ai.png" alt="Papermind_ai" width="800">
</p>

<p align="center">
  <img src="./assets/Graph.png" alt="Graph" width="400">
</p>

## Research Workflows

PaperMind is designed for the parts of reading that usually spill across tabs, notes, and spreadsheets.

- **Ask mode** <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>⇧</kbd> + <kbd>A</kbd> helps turn a local library into a source-backed research assistant: it retrieves relevant papers, answers with citations, and keeps each claim close to the original PDF evidence.

  <p align="center">
    <img src="./assets/Ask_mode.png" alt="Ask_mode" width="400">
  </p>

- **Experiment Compare** <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>⇧</kbd> + <kbd>M</kbd> is for reading related papers side by side. Select several papers, open Compare, and PaperMind can assemble a paper-style table across shared datasets, metrics, proposed methods, baselines, and experimental settings. The result can also be copied as a fuller LaTeX table snippet for notes or drafts.

  <p align="center">
    <img src="./assets/Compare.png" alt="Compare" width="400">
  </p>

- **arXiv Recommendations** helps keep a research direction fresh without repeatedly searching by hand. Add recommendation keywords in Feeds, refresh when needed, and PaperMind will retrieve related arXiv papers, rank them by relevance, and make it easy to add useful papers to the library.

  <p align="center">
    <img src="./assets/arxiv_recommand.png" alt="arXiv Recommendations" width="800">
  </p>

## Why This Fork

In my own research workflow, I often need to read papers, ask follow-up questions with local context, and quickly verify whether an answer is actually grounded in the original source.

PaperMind is built for that exact loop:

**collect papers → ask with context → inspect evidence → jump back to source → continue reading and writing.**

The goal is not only to make paper management more convenient, but also to make AI-assisted reading more accountable by keeping answers connected to their supporting evidence.

## Quick Start

- Build and run:

  - `pnpm install`
  - `pnpm dev`

- Production build examples:
  - `pnpm build-win`
  - `pnpm build-mac-arm`
  - `pnpm build-linux`

## Acknowledgement

Core architecture and many foundational features come from the original **Paperlib** project by Future-Scholars and contributors.

This fork stands on top of their excellent work and extends it toward a more evidence-aware, RAG-centered academic reading workflow.

## License

This fork remains under **GPL-3.0** because it is based on GPL-licensed upstream code.

See [LICENSE](./LICENSE).
