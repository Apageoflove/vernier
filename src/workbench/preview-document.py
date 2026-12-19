"""Read bounded Office/ZIP previews or render one local PDF page without extracting files."""
import base64
import io
import json
import math
from pathlib import Path
import posixpath
import re
import sys
from xml.etree import ElementTree as ET
from zipfile import ZipFile

class Preview:
    """Collect lines subject to a single output budget."""
    def __init__(self):
        self.lines = []
        self.length = 0
        self.cut = False

    def add(self, text):
        """Keep visible content within the panel's text limit."""
        remaining = 40000 - self.length
        if remaining <= 1:
            self.cut = True
            return
        self.lines.append(text[:remaining-1])
        self.length += len(self.lines[-1]) + 1
        self.cut |= len(text) >= remaining

def tag(node):
    """Ignore namespace prefixes in document XML."""
    return node.tag.rsplit('}', 1)[-1]

def joined(node, name):
    """Read displayed text runs from an Office XML subtree."""
    return ''.join(child.text or '' for child in node.iter() if tag(child) == name)

def office(path):
    """Read common document parts using bounded, archive-local paths only."""
    out = Preview()
    with ZipFile(path) as archive:
        parts = archive.infolist()
        if len(parts) > 12000:
            raise ValueError('压缩包条目过多')
        budget = 16 * 1024 * 1024
        def xml(name):
            nonlocal budget
            info = archive.getinfo(name)
            if info.file_size > min(budget, 6 * 1024 * 1024):
                raise ValueError('文档内容超过预览上限')
            budget -= info.file_size
            raw = archive.read(info)
            if b'<!DOCTYPE' in raw.upper() or b'<!ENTITY' in raw.upper():
                raise ValueError('不支持带实体声明的文档')
            return ET.fromstring(raw)
        suffix = path.suffix.lower()
        if suffix == '.zip':
            for item in parts[:500]:
                out.add(f'{item.filename}  {item.file_size:,} B')
            out.cut |= len(parts) > 500
        elif suffix == '.docx':
            for para in xml('word/document.xml').iter():
                if tag(para) == 'p':
                    out.add(joined(para, 't'))
                if out.cut: break
        elif suffix == '.pptx':
            slides = sorted((n for n in archive.namelist() if re.fullmatch(r'ppt/slides/slide\d+\.xml', n)), key=lambda n:int(re.search(r'(\d+)\.xml$',n)[1]))
            for count, name in enumerate(slides[:64], 1):
                out.add(f'幻灯片 {count}')
                for n in xml(name).iter():
                    if tag(n) == 't': out.add(n.text or '')
                if out.cut: break
            out.cut |= len(slides) > 64
        elif suffix == '.xlsx':
            shared = []
            if 'xl/sharedStrings.xml' in archive.namelist():
                shared = [joined(n, 't') for n in xml('xl/sharedStrings.xml') if tag(n)=='si']
            targets = {n.get('Id'):n.get('Target','') for n in xml('xl/_rels/workbook.xml.rels') if n.get('TargetMode')!='External'}
            sheets = [n for n in xml('xl/workbook.xml').iter() if tag(n)=='sheet']
            for sheet in sheets[:12]:
                key = next((v for k,v in sheet.attrib.items() if k.rsplit('}',1)[-1]=='id'),None)
                dest = targets.get(key,'')
                name = posixpath.normpath(dest.lstrip('/') if dest.startswith('/') else posixpath.join('xl',dest))
                if not name.startswith('xl/worksheets/'): continue
                out.add('工作表 · ' + sheet.get('name',''))
                rows = (n for n in xml(name).iter() if tag(n)=='row')
                for index, row in enumerate(rows):
                    if index >= 100: out.cut=True; break
                    cells=[]
                    for col, cell in enumerate(c for c in row if tag(c)=='c'):
                        if col>=32: out.cut=True;break
                        val = joined(cell,'v')
                        if cell.get('t')=='s' and val.isdigit() and int(val)<len(shared): val=shared[int(val)]
                        elif cell.get('t')=='inlineStr': val=joined(cell,'t')
                        elif not val and joined(cell,'f'): val='='+joined(cell,'f')
                        cells.append(f"{cell.get('r','')} {val}".strip())
                    out.add('  │  '.join(cells))
                    if out.length>=39999: break
                if out.length>=39999: break
            out.cut |= len(sheets)>12
        else:
            raise ValueError('不支持该预览')
    return {'text':'\n'.join(out.lines),'truncated':out.cut}

def pdf(path, page):
    """Render a page into pixels; PDF scripts, links and attachments are never executed."""
    import pypdfium2 as pdfium
    doc=pdfium.PdfDocument(str(path))
    try:
        count=len(doc)
        if page==0: return {'pages':count}
        if page<1 or page>count: raise ValueError('页码超出范围')
        obj=doc[page-1]
        try:
            width,height=obj.get_size()
            if min(width,height)<=0 or not math.isfinite(width+height): raise ValueError('PDF 页面尺寸无效')
            bitmap=obj.render(scale=min(2,1400/max(width,height)))
            try:
                buf=io.BytesIO()
                bitmap.to_pil().save(buf,format='PNG')
                return {'png':base64.b64encode(buf.getvalue()).decode('ascii')}
            finally: bitmap.close()
        finally: obj.close()
    finally: doc.close()

if __name__=='__main__':
    try:
        file=Path(sys.argv[1])
        if not file.is_absolute() or file.stat().st_size>64*1024*1024: raise ValueError('文件超出本地预览范围')
        result=pdf(file,int(sys.argv[2])) if file.suffix.lower()=='.pdf' else office(file)
        print(json.dumps(result,ensure_ascii=False))
    except Exception:
        print('文档受保护、损坏或超过预览上限，请使用本地应用。',file=sys.stderr)
        sys.exit(1)
