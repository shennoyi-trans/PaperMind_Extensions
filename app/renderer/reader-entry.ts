import * as mupdf from "mupdf";

type Quad = [number, number, number, number, number, number, number, number];
type Rect = [number, number, number, number];
type TextChar = {
  char: string;
  index: number;
  line: number;
  x: number;
  y: number;
  width: number;
  height: number;
};
type TextLine = {
  line: number;
  chars: TextChar[];
  x: number;
  y: number;
  width: number;
  height: number;
};
type PageTextMap = {
  pageNumber: number;
  chars: TextChar[];
  lines: TextLine[];
  text: string;
};
type SelectionPosition = {
  pageNumber: number;
  index: number;
};

const params = new URLSearchParams(window.location.search);
const rawFile = params.get("file") || "";
const searchText = (params.get("search") || "").replace(/\s+/g, " ").trim();
const initialPage = Math.max(1, Number(params.get("page") || "1") || 1);
let zoom = Math.max(40, Math.min(260, Number(params.get("zoom") || "100") || 100));
const dpr = Math.max(1, window.devicePixelRatio || 1);
let rerenderTimer: ReturnType<typeof setTimeout> | undefined;
let documentPromise: Promise<mupdf.Document> | undefined;
let currentPage = initialPage;
let renderVersion = 0;
let activeSelection:
  | {
      anchor: SelectionPosition;
      focus: SelectionPosition;
      dragging: boolean;
    }
  | null = null;
let selectedText = "";
const pageTextMaps = new Map<number, PageTextMap>();
const pageHostMap = new Map<number, HTMLDivElement>();

const root = document.getElementById("reader") as HTMLDivElement;
const style = document.createElement("style");
style.textContent = `
html,
body,
#reader {
  width: 100%;
  height: 100%;
  margin: 0;
  overflow: hidden;
  color: #111827;
  background: #3f3f46;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

.reader-scroll {
  width: 100%;
  height: 100%;
  overflow: auto;
  box-sizing: border-box;
  padding: 24px 0;
}

.reader-page {
  position: relative;
  margin: 0 auto 18px;
  background: white;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}

.reader-page canvas {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  z-index: 1;
}

.reader-highlight {
  position: absolute;
  inset: 0;
  pointer-events: none;
  mix-blend-mode: multiply;
  z-index: 2;
}

.reader-text-layer {
  position: absolute;
  inset: 0;
  color: rgba(0, 0, 0, 0.01);
  cursor: text;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  z-index: 5;
}

.reader-text-char {
  position: absolute;
  display: inline-block;
  color: rgba(0, 0, 0, 0.01);
  white-space: pre;
  line-height: 1;
  transform-origin: left top;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.reader-selection-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 4;
}

.reader-selection-rect {
  position: absolute;
  border-radius: 2px;
  background: rgba(59, 130, 246, 0.34);
}

.reader-empty,
.reader-error,
.reader-loading {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
  color: #e5e7eb;
  font-size: 13px;
}
`;
document.head.appendChild(style);

const toFileURL = (value: string) => {
  if (/^(?:file|https?):\/\//i.test(value)) {
    return value;
  }
  const normalized = value.replace(/\\/g, "/");
  if (/^[a-z]:\//i.test(normalized)) {
    return `file:///${normalized}`;
  }
  if (normalized.startsWith("/")) {
    return `file://${normalized}`;
  }
  return value;
};

const normalizeSearch = (value: string) =>
  `${value || ""}`.replace(/\s+/g, " ").trim();

const searchCandidates = (value: string) => {
  const normalized = normalizeSearch(value);
  if (!normalized) {
    return [];
  }

  return Array.from(
    new Set(
      [
        normalized,
        ...normalized.split(/(?<=[.!?。！？;；])\s+/g),
        normalized.slice(0, 180),
        normalized.slice(0, 120),
        normalized.slice(0, 80),
        ...normalized
          .split(/\s+/g)
          .filter((term) => term.length >= 8)
          .slice(0, 6),
      ]
        .map((item) => normalizeSearch(item))
        .filter((item) => item.length >= 4)
    )
  );
};

const transformPoint = (
  x: number,
  y: number,
  matrix: [number, number, number, number, number, number],
  offsetX: number,
  offsetY: number
) => ({
  x: matrix[0] * x + matrix[2] * y + matrix[4] - offsetX,
  y: matrix[1] * x + matrix[3] * y + matrix[5] - offsetY,
});

const quadToRect = (
  quad: Quad,
  matrix: [number, number, number, number, number, number],
  offsetX: number,
  offsetY: number,
  divisor = dpr
) => {
  const points = [
    transformPoint(quad[0], quad[1], matrix, offsetX, offsetY),
    transformPoint(quad[2], quad[3], matrix, offsetX, offsetY),
    transformPoint(quad[4], quad[5], matrix, offsetX, offsetY),
    transformPoint(quad[6], quad[7], matrix, offsetX, offsetY),
  ];
  const xs = points.map((point) => point.x / divisor);
  const ys = points.map((point) => point.y / divisor);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(2, Math.max(...xs) - x);
  const height = Math.max(2, Math.max(...ys) - y);
  return { x, y, width, height };
};

const buildTextLayer = (
  page: mupdf.Page,
  cssScale: number,
  bounds: Rect,
  pageNumber: number
) => {
  const textLayer = document.createElement("div");
  textLayer.className = "reader-text-layer";
  const chars: TextChar[] = [];
  const lines = new Map<number, TextChar[]>();
  let lineIndex = -1;

  try {
    const textPage = page.toStructuredText("preserve-whitespace");
    const cssMatrix: [number, number, number, number, number, number] = [
      cssScale,
      0,
      0,
      cssScale,
      -bounds[0] * cssScale,
      -bounds[1] * cssScale,
    ];

    textPage.walk({
      beginLine: () => {
        lineIndex += 1;
        lines.set(lineIndex, []);
      },
      onChar: (char: string, _origin, _font, size, quad: Quad) => {
        if (!char) {
          return;
        }
        const rect = quadToRect(quad, cssMatrix, 0, 0, 1);
        const textChar: TextChar = {
          char,
          index: chars.length,
          line: Math.max(0, lineIndex),
          x: rect.x,
          y: rect.y,
          width: Math.max(rect.width, 2),
          height: Math.max(rect.height, size * cssScale * 0.8, 4),
        };
        chars.push(textChar);
        lines.get(textChar.line)?.push(textChar);
        const span = document.createElement("span");
        span.className = "reader-text-char";
        span.textContent = char;
        span.style.left = `${textChar.x}px`;
        span.style.top = `${textChar.y}px`;
        span.style.width = `${textChar.width}px`;
        span.style.height = `${textChar.height}px`;
        span.style.fontSize = `${Math.max(4, size * cssScale)}px`;
        span.style.fontFamily = "serif";
        textLayer.appendChild(span);
      },
    });
  } catch {
    // The page image remains usable even if the text layer cannot be built.
  }

  const textLines: TextLine[] = Array.from(lines.entries())
    .map(([line, lineChars]) => {
      const visibleChars = lineChars.filter((item) => item.char.trim());
      const targetChars = visibleChars.length > 0 ? visibleChars : lineChars;
      const minX = Math.min(...targetChars.map((item) => item.x));
      const minY = Math.min(...targetChars.map((item) => item.y));
      const maxX = Math.max(...targetChars.map((item) => item.x + item.width));
      const maxY = Math.max(...targetChars.map((item) => item.y + item.height));
      return {
        line,
        chars: lineChars,
        x: Number.isFinite(minX) ? minX : 0,
        y: Number.isFinite(minY) ? minY : 0,
        width: Number.isFinite(maxX - minX) ? maxX - minX : 0,
        height: Number.isFinite(maxY - minY) ? maxY - minY : 0,
      };
    })
    .filter((line) => line.chars.length > 0)
    .sort((lineA, lineB) => lineA.y - lineB.y || lineA.x - lineB.x);

  pageTextMaps.set(pageNumber, {
    pageNumber,
    chars,
    lines: textLines,
    text: chars.map((item) => item.char).join(""),
  });

  return textLayer;
};

const findPageMatches = (
  page: mupdf.Page,
  candidates: string[]
): Quad[][] => {
  for (const candidate of candidates) {
    try {
      const hits = page.search(candidate, 12) as Quad[][];
      if (hits.length > 0) {
        return hits;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return [];
};

const orderedSelection = () => {
  if (!activeSelection) {
    return null;
  }

  const { anchor, focus } = activeSelection;
  const anchorFirst =
    anchor.pageNumber < focus.pageNumber ||
    (anchor.pageNumber === focus.pageNumber && anchor.index <= focus.index);
  return anchorFirst
    ? { start: anchor, end: focus }
    : { start: focus, end: anchor };
};

const clearSelectionLayers = () => {
  document
    .querySelectorAll<HTMLElement>(".reader-selection-layer")
    .forEach((layer) => {
      layer.innerHTML = "";
    });
};

const pageAtPoint = (clientX: number, clientY: number) => {
  const target = document.elementFromPoint(clientX, clientY);
  const direct = target?.closest?.(".reader-page") as HTMLDivElement | null;
  if (direct) {
    return direct;
  }

  const pages = Array.from(
    document.querySelectorAll<HTMLDivElement>(".reader-page")
  );
  return (
    pages.find((page) => {
      const rect = page.getBoundingClientRect();
      return clientY >= rect.top && clientY <= rect.bottom;
    }) || null
  );
};

const nearestLine = (textMap: PageTextMap, y: number) => {
  if (textMap.lines.length === 0) {
    return null;
  }

  let best = textMap.lines[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const line of textMap.lines) {
    const top = line.y;
    const bottom = line.y + line.height;
    const distance =
      y >= top && y <= bottom
        ? 0
        : Math.min(Math.abs(y - top), Math.abs(y - bottom));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = line;
    }
  }
  return best;
};

const positionFromPoint = (
  pageHost: HTMLDivElement,
  clientX: number,
  clientY: number
): SelectionPosition | null => {
  const pageNumber = Number(pageHost.dataset.page || "0");
  const textMap = pageTextMaps.get(pageNumber);
  if (!textMap || textMap.chars.length === 0) {
    return null;
  }

  const rect = pageHost.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const hit = textMap.chars.find(
    (item) =>
      x >= item.x &&
      x <= item.x + item.width &&
      y >= item.y - item.height * 0.35 &&
      y <= item.y + item.height * 1.35
  );
  if (hit) {
    return {
      pageNumber,
      index: x > hit.x + hit.width / 2 ? hit.index + 1 : hit.index,
    };
  }

  const line = nearestLine(textMap, y);
  if (!line || line.chars.length === 0) {
    return { pageNumber, index: 0 };
  }

  const first = line.chars[0];
  const last = line.chars[line.chars.length - 1];
  if (x <= first.x) {
    return { pageNumber, index: first.index };
  }
  if (x >= last.x + last.width) {
    return { pageNumber, index: last.index + 1 };
  }

  let closest = first;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const char of line.chars) {
    const midpoint = char.x + char.width / 2;
    const distance = Math.abs(x - midpoint);
    if (distance < closestDistance) {
      closestDistance = distance;
      closest = char;
    }
  }

  return {
    pageNumber,
    index: x > closest.x + closest.width / 2 ? closest.index + 1 : closest.index,
  };
};

const selectionTextForPage = (textMap: PageTextMap, start: number, end: number) => {
  const chars = textMap.chars.slice(start, end);
  let text = "";
  let lastLine = chars[0]?.line ?? 0;
  for (const char of chars) {
    if (char.line !== lastLine) {
      text += "\n";
      lastLine = char.line;
    }
    text += char.char;
  }
  return text;
};

const updateSelectionView = () => {
  clearSelectionLayers();
  const range = orderedSelection();
  if (!range) {
    selectedText = "";
    return;
  }

  const selectedPages: string[] = [];
  for (const [pageNumber, textMap] of Array.from(pageTextMaps.entries()).sort(
    ([pageA], [pageB]) => pageA - pageB
  )) {
    if (pageNumber < range.start.pageNumber || pageNumber > range.end.pageNumber) {
      continue;
    }

    const start =
      pageNumber === range.start.pageNumber ? range.start.index : 0;
    const end =
      pageNumber === range.end.pageNumber
        ? range.end.index
        : textMap.chars.length;
    if (end <= start) {
      continue;
    }

    const host = pageHostMap.get(pageNumber);
    const layer = host?.querySelector<HTMLElement>(".reader-selection-layer");
    if (!layer) {
      continue;
    }

    selectedPages.push(selectionTextForPage(textMap, start, end));
    for (const line of textMap.lines) {
      const chars = line.chars.filter(
        (char) => char.index >= start && char.index < end
      );
      if (chars.length === 0) {
        continue;
      }
      const minX = Math.min(...chars.map((char) => char.x));
      const minY = Math.min(...chars.map((char) => char.y));
      const maxX = Math.max(...chars.map((char) => char.x + char.width));
      const maxY = Math.max(...chars.map((char) => char.y + char.height));
      const selectionRect = document.createElement("div");
      selectionRect.className = "reader-selection-rect";
      selectionRect.style.left = `${minX}px`;
      selectionRect.style.top = `${minY}px`;
      selectionRect.style.width = `${Math.max(2, maxX - minX)}px`;
      selectionRect.style.height = `${Math.max(2, maxY - minY)}px`;
      layer.appendChild(selectionRect);
    }
  }

  selectedText = selectedPages.join("\n\n");
};

const renderMessage = (className: string, text: string) => {
  root.innerHTML = `<div class="${className}">${text}</div>`;
};

const loadDocument = async () => {
  if (!rawFile) {
    throw new Error("No PDF file was provided.");
  }
  if (!documentPromise) {
    documentPromise = fetch(toFileURL(rawFile)).then(async (response) => {
      if (!response.ok) {
        throw new Error(`Failed to load PDF: ${response.status}`);
      }
      const bytes = await response.arrayBuffer();
      return mupdf.Document.openDocument(bytes, "application/pdf");
    });
  }
  return documentPromise;
};

const updateCurrentPageFromDOM = () => {
  const scroll = root.querySelector<HTMLDivElement>(".reader-scroll");
  if (!scroll) {
    return;
  }

  const pages = Array.from(
    scroll.querySelectorAll<HTMLDivElement>(".reader-page")
  );
  const viewportCenter = scroll.scrollTop + scroll.clientHeight / 2;
  let bestPage = currentPage;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const page of pages) {
    const pageCenter = page.offsetTop + page.offsetHeight / 2;
    const distance = Math.abs(pageCenter - viewportCenter);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestPage = Number(page.dataset.page || bestPage);
    }
  }
  currentPage = bestPage;
};

const notifyNavigation = (direction: "back" | "forward") => {
  window.open(`papermind-reader://navigate/${direction}?t=${Date.now()}`, "_blank");
};

const scheduleRender = () => {
  updateCurrentPageFromDOM();
  if (rerenderTimer) {
    clearTimeout(rerenderTimer);
  }
  rerenderTimer = setTimeout(() => {
    void renderPDF();
  }, 80);
};

const installReaderControls = () => {
  window.addEventListener(
    "mousedown",
    (event) => {
      if (event.button !== 0) {
        return;
      }
      const page = pageAtPoint(event.clientX, event.clientY);
      if (!page) {
        activeSelection = null;
        updateSelectionView();
        return;
      }
      const position = positionFromPoint(page, event.clientX, event.clientY);
      if (!position) {
        return;
      }
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      activeSelection = {
        anchor: position,
        focus: position,
        dragging: true,
      };
      updateSelectionView();
    },
    true
  );
  window.addEventListener(
    "mousemove",
    (event) => {
      if (!activeSelection?.dragging) {
        return;
      }
      const page = pageAtPoint(event.clientX, event.clientY);
      if (!page) {
        return;
      }
      const position = positionFromPoint(page, event.clientX, event.clientY);
      if (!position) {
        return;
      }
      event.preventDefault();
      activeSelection.focus = position;
      updateSelectionView();
    },
    true
  );
  window.addEventListener(
    "mouseup",
    (event) => {
      const direction =
        event.button === 3 ? "back" : event.button === 4 ? "forward" : null;
      if (direction) {
        event.preventDefault();
        event.stopPropagation();
        notifyNavigation(direction);
        return;
      }
      if (event.button === 0 && activeSelection?.dragging) {
        event.preventDefault();
        activeSelection.dragging = false;
      }
    },
    true
  );
  window.addEventListener(
    "auxclick",
    (event) => {
      const direction =
        event.button === 3 ? "back" : event.button === 4 ? "forward" : null;
      if (!direction) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      notifyNavigation(direction);
    },
    true
  );
  window.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey && !event.metaKey) {
        return;
      }
      event.preventDefault();
      zoom = Math.max(
        40,
        Math.min(260, zoom + (event.deltaY < 0 ? 10 : -10))
      );
      scheduleRender();
    },
    { capture: true, passive: false }
  );
  window.addEventListener(
    "copy",
    (event) => {
      if (!selectedText) {
        return;
      }
      event.preventDefault();
      event.clipboardData?.setData("text/plain", selectedText);
    },
    true
  );
  window.addEventListener(
    "keydown",
    (event) => {
      const direction =
        event.key === "BrowserBack" || (event.altKey && event.key === "ArrowLeft")
          ? "back"
          : event.key === "BrowserForward" ||
              (event.altKey && event.key === "ArrowRight")
            ? "forward"
            : null;
      if (direction) {
        event.preventDefault();
        event.stopPropagation();
        notifyNavigation(direction);
        return;
      }

      if (!event.ctrlKey && !event.metaKey) {
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoom = Math.max(40, zoom - 10);
        scheduleRender();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoom = Math.min(260, zoom + 10);
        scheduleRender();
      } else if (event.key === "0") {
        event.preventDefault();
        zoom = 100;
        scheduleRender();
      }
    },
    true
  );
};

installReaderControls();

const findHighlightTarget = (
  doc: mupdf.Document,
  candidates: string[],
  startIndex: number
) => {
  if (candidates.length === 0) {
    return null;
  }

  const pageCount = doc.countPages();
  const ordered = [
    startIndex,
    ...Array.from({ length: pageCount }, (_value, index) => index).filter(
      (index) => index !== startIndex
    ),
  ];

  for (const index of ordered) {
    const page = doc.loadPage(index);
    const hits = findPageMatches(page, candidates);
    if (hits.length > 0) {
      return { index, hits };
    }
  }

  return null;
};

const renderPDF = async () => {
  if (!rawFile) {
    renderMessage("reader-empty", "No PDF file was provided.");
    return;
  }

  const version = (renderVersion += 1);
  if (!documentPromise) {
    renderMessage("reader-loading", "Loading PDF...");
  }

  const doc = await loadDocument();
  if (version !== renderVersion) {
    return;
  }

  const pageCount = doc.countPages();
  const targetPage = Math.max(1, Math.min(pageCount, currentPage));
  const scale = (zoom / 100) * dpr;
  const cssScale = zoom / 100;
  const matrix = mupdf.Matrix.scale(scale, scale);
  const candidates = searchCandidates(searchText);
  const startIndex = targetPage - 1;
  const highlightTarget = findHighlightTarget(doc, candidates, startIndex);
  if (highlightTarget) {
    currentPage = highlightTarget.index + 1;
  }

  root.innerHTML = "";
  pageTextMaps.clear();
  pageHostMap.clear();
  activeSelection = null;
  selectedText = "";
  const scroll = document.createElement("div");
  scroll.className = "reader-scroll";
  root.appendChild(scroll);
  scroll.addEventListener("scroll", () => {
    updateCurrentPageFromDOM();
  });

  const pageHosts: HTMLDivElement[] = [];
  for (let index = 0; index < pageCount; index += 1) {
    const page = doc.loadPage(index);
    const bounds = page.getBounds() as Rect;
    const host = document.createElement("div");
    host.className = "reader-page";
    host.dataset.page = `${index + 1}`;
    host.style.width = `${(bounds[2] - bounds[0]) * cssScale}px`;
    host.style.height = `${(bounds[3] - bounds[1]) * cssScale}px`;
    scroll.appendChild(host);
    pageHosts.push(host);
    pageHostMap.set(index + 1, host);
  }

  const renderPage = (index: number) => {
    if (version !== renderVersion) {
      return;
    }
    const host = pageHosts[index];
    if (!host || host.dataset.rendered === "true") {
      return;
    }
    host.dataset.rendered = "true";

    const page = doc.loadPage(index);
    const bounds = page.getBounds() as Rect;
    const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, true);
    const width = pixmap.getWidth();
    const height = pixmap.getHeight();

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.style.width = `${width / dpr}px`;
    canvas.style.height = `${height / dpr}px`;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.putImageData(new ImageData(pixmap.getPixels(), width, height), 0, 0);
    }
    host.appendChild(canvas);
    const selectionLayer = document.createElement("div");
    selectionLayer.className = "reader-selection-layer";
    host.appendChild(selectionLayer);
    host.appendChild(buildTextLayer(page, cssScale, bounds, index + 1));

    if (highlightTarget && highlightTarget.index === index) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", "reader-highlight");
        svg.setAttribute("viewBox", `0 0 ${width / dpr} ${height / dpr}`);
        svg.setAttribute("width", `${width / dpr}`);
        svg.setAttribute("height", `${height / dpr}`);

        for (const hit of highlightTarget.hits.slice(0, 8)) {
          for (const quad of hit) {
            const rect = quadToRect(quad, matrix, pixmap.getX(), pixmap.getY());
            const element = document.createElementNS(
              "http://www.w3.org/2000/svg",
              "rect"
            );
            element.setAttribute("x", `${rect.x}`);
            element.setAttribute("y", `${rect.y}`);
            element.setAttribute("width", `${rect.width}`);
            element.setAttribute("height", `${rect.height}`);
            element.setAttribute("rx", "1.5");
            element.setAttribute("fill", "rgba(255, 214, 10, 0.48)");
            element.setAttribute("stroke", "rgba(245, 158, 11, 0.9)");
            element.setAttribute("stroke-width", "1");
            svg.appendChild(element);
          }
        }
        host.appendChild(svg);
    }
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          renderPage(pageHosts.indexOf(entry.target as HTMLDivElement));
        }
      }
    },
    { root: scroll, rootMargin: "900px 0px" }
  );

  for (const host of pageHosts) {
    observer.observe(host);
  }

  const scrollIndex = highlightTarget?.index ?? startIndex;
  pageHosts[scrollIndex]?.scrollIntoView({ block: "center" });
  renderPage(scrollIndex);

  for (const nearby of [scrollIndex - 1, scrollIndex + 1]) {
    if (nearby >= 0 && nearby < pageCount) {
      renderPage(nearby);
    }
  }
};

renderPDF().catch((error) => {
  renderMessage("reader-error", `${error?.message || error}`);
});
