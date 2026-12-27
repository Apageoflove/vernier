"""Extract local PDF evidence without modifying the source or executing embedded content."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys
import pymupdf as pdf


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def pages(spec, count):
    selected = set()
    for term in spec.split(','):
        if not re.fullmatch(r'\d{1,6}(-\d{1,6})?', term):
            raise ValueError('invalid page range')
        ends = term.split('-')
        lo, hi = int(ends[0]), int(ends[-1])
        if not 1 <= lo <= hi <= count or hi-lo >= 30:
            raise ValueError('check page range (1-based, 30 pages per run)')
        selected.update(range(lo, hi+1))
    if len(selected) > 30:
        raise ValueError('split into batches of up to 30 pages')
    return sorted(selected)


def extract(path, output, spec):
    root = Path.cwd().resolve()
    path = path.resolve(strict=True)
    parent = output.parent.resolve(strict=True)
    if not path.is_relative_to(root) or not parent.is_relative_to(root) or output.name in ('', '.', '..'):
        raise ValueError('run from the authorized project directory')
    if path.suffix.lower() != '.pdf' or not path.is_file() or path.stat().st_size > 100_000_000:
        raise ValueError('expected a local PDF up to 100 MB')
    result = {'source': path.relative_to(root).as_posix(), 'sha256': digest(path),
              'pymupdf': pdf.VersionBind, 'pages': []}
    with pdf.open(path) as doc:
        if doc.needs_pass or not doc.is_pdf or not (doc.permissions & pdf.PDF_PERM_COPY):
            raise ValueError('document unavailable for extraction')
        selected = pages(spec or '1-'+str(min(len(doc), 10)), len(doc))
        output.mkdir(exist_ok=False)
        used = 0

        def save(name, data):
            nonlocal used
            used += len(data)
            if used > 80_000_000:
                raise ValueError('output limit reached, use a smaller range')
            with (output / name).open('xb') as stream:
                stream.write(data)
            return {'file': name, 'sha256': hashlib.sha256(data).hexdigest()}

        for n in selected:
            page = doc[n-1]
            base = f'p{n:04d}'
            images = page.get_image_info()
            if sum(i['width']*i['height'] for i in images) > 45_000_000 or len(images)>200:
                raise ValueError('large image workload, inspect manually')
            blocks = page.get_text('blocks', sort=True)
            text = '\n'.join(b[4] for b in blocks if b[6] == 0)
            captions = [{'bbox': b[:4], 'text': b[4][:600]} for b in blocks
                        if b[6] == 0 and re.match(r'^\s*(fig(?:ure)?\.?|table|图|表)\s*\d', b[4], re.I)]
            row = {'page': n, 'captionCandidates': captions, 'imageRegions': [],
                   'text': save(base+'.txt', text.encode()), 'textLayer': bool(text.strip())}
            # Page snapshots preserve vectors and captions. Raster regions may also be logos or tiles.
            scale = min(2, 2000/max(page.rect.width, page.rect.height))
            matrix = pdf.Matrix(scale, scale)
            def render(name, clip):
                return save(name, page.get_pixmap(matrix=matrix, clip=clip, annots=False).tobytes('png'))
            row['snapshot'] = render(base+'.png', page.rect)
            seen = set()
            for image in images:
                box = (pdf.Rect(image['bbox'])*page.rotation_matrix) & page.rect
                if box.is_empty or min(box.width,box.height)<20 or tuple(box) in seen:
                    continue
                if len(seen)>=40:
                    row['regionsTruncated'] = True
                    break
                seen.add(tuple(box))
                row['imageRegions'].append({'bbox': list(box), **render(base+f'-region-{len(seen):02d}.png',box)})
            result['pages'].append(row)
    if result['sha256'] != digest(path):
        raise ValueError('source changed during extraction')
    # This final manifest is the completion marker. Partial results never count as a finished run.
    save('manifest.json', json.dumps(result, ensure_ascii=False, indent=2).encode())
    print(json.dumps({'pages':len(selected), 'regions':sum(len(p['imageRegions']) for p in result['pages']),
                      'manifest':str(output/'manifest.json')}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('pdf', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--pages')
    args = parser.parse_args()
    try:
        extract(args.pdf, args.output, args.pages)
    except (RuntimeError, ValueError, OSError) as err:
        sys.exit(str(err))
