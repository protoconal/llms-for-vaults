#!/usr/bin/env python3

import html
import pathlib
import re
import sys
import zipfile
from html.parser import HTMLParser
try:
    from defusedxml import ElementTree
    _HAS_DEFUSEDXML = True
except ImportError:
    from xml.etree import ElementTree
    _HAS_DEFUSEDXML = False

_UNSAFE_XML_DECL = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


def parse_xml(raw):
    if not _HAS_DEFUSEDXML:
        if raw.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
            text = raw.decode("utf-32", errors="replace")
        elif raw.startswith((b"\xff\xfe", b"\xfe\xff")):
            text = raw.decode("utf-16", errors="replace")
        elif b"\x00" in raw:
            raise ValueError("Refusing to parse XML containing NUL bytes without defusedxml.")
        else:
            text = raw.decode("utf-8", errors="replace")
        if _UNSAFE_XML_DECL.search(text):
            raise ValueError("Refusing to parse XML containing DOCTYPE or ENTITY declarations.")
    return ElementTree.fromstring(raw)


class TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, data):
        text = " ".join(data.split())
        if text:
            self.parts.append(text)


def text_from_html(raw):
    parser = TextExtractor()
    parser.feed(html.unescape(raw))
    return "\n\n".join(parser.parts)


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def convert(epub_path, output_dir):
    epub_path = pathlib.Path(epub_path)
    output_dir = pathlib.Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(epub_path) as archive:
        container = parse_xml(archive.read("META-INF/container.xml"))
        rootfile = next(
            element for element in container.iter()
            if local_name(element.tag) == "rootfile"
        )
        opf_path = rootfile.attrib["full-path"]
        opf = parse_xml(archive.read(opf_path))

        manifest = {}
        for element in opf.iter():
            if local_name(element.tag) == "item":
                item_id = element.attrib.get("id")
                href = element.attrib.get("href")
                if item_id and href:
                    manifest[item_id] = href

        opf_dir = pathlib.PurePosixPath(opf_path).parent
        chapters = []
        for element in opf.iter():
            if local_name(element.tag) != "itemref":
                continue
            href = manifest.get(element.attrib.get("idref"))
            if href:
                path = str(opf_dir / href) if str(opf_dir) != "." else href
                chapters.append(path)

        sections = []
        for index, chapter in enumerate(chapters, 1):
            try:
                raw = archive.read(chapter).decode("utf-8", errors="replace")
            except KeyError:
                continue
            text = text_from_html(raw)
            if text:
                sections.append(f"## Chapter {index}\n\n{text}")

    title = epub_path.stem
    markdown = f"# {title}\n\n" + "\n\n".join(sections)
    output_path = output_dir / f"{title}.md"
    output_path.write_text(markdown, encoding="utf-8")
    print(f"Created {output_path.name} ({len(sections)} chapters)")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: convert-epub.py <input.epub> <output-dir>")
    convert(sys.argv[1], sys.argv[2])
