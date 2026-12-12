"""Apply an approved list of wall adjustments on a staging DWG with AutoCAD and read it back."""
import argparse
from collections import Counter
import json
from pathlib import Path
import shutil
import stat
import subprocess

import numpy as np

AUTOCAD = Path("C:/Program Files/Autodesk/AutoCAD 2020/accoreconsole.exe")


def run(stage, title, code, drawing="revision.dwg"):
    script = stage / (title + ".scr")
    script.write_text(code + "\n", encoding="ascii")
    response = subprocess.run([str(AUTOCAD), "/i", str(stage/drawing), "/s", str(script)],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=150)
    (stage/(title+".log")).write_bytes(response.stdout)
    response.check_returncode()


def inspect(stage, name):
    target = (stage/(name+".tsv")).as_posix()
    code = f'''(setq f (open "{target}" "w") all (ssget "_X" (list (cons 410 "Model"))) idx 0)
(repeat (sslength all) (setq en (ssname all idx) d (entget en) h (cdr (assoc 5 d)) ty (cdr (assoc 0 d)) ly (cdr (assoc 8 d)) idx (1+ idx)) (write-line (strcat "E\\t" h "\\t" ty "\\t" ly) f) (if (and (= ty "LWPOLYLINE") (= ly "JMD")) (foreach v d (if (= (car v) 10) (write-line (strcat "V\\t" h "\\t" (rtos (cadr v) 2 8) "\\t" (rtos (caddr v) 2 8)) f)) (if (and (= (car v) 42) (/= (cdr v) 0.0)) (write-line (strcat "B\\t" h) f)))) (if (member ty '("TEXT" "MTEXT")) (write-line (strcat "T\\t" h "\\t" (vl-princ-to-string (assoc 10 d)) "\\t" (cdr (assoc 1 d))) f)))
(close f)
_.QUIT
'''
    drawing = "revision.dwg"
    if name == "reopened":
        # Core Console may silently resave a writable drawing in the default
        # DWG format on QUIT, even when the script only queried entities.
        drawing = "verification_readonly.dwg"
        shutil.copyfile(stage/"walls.dwg",stage/drawing)
        (stage/drawing).chmod(stat.S_IREAD)
    run(stage,"read_"+name,code,drawing)


def revise(stage):
    updates = json.loads((stage/"updates.json").read_text("utf8"))
    if not updates or not (stage/"source.tsv").exists():
        raise ValueError("Missing inspected source drawing or proposed wall corrections")
    code = ['(setq ok 0 bad 0)',
            '''(defun move-wall (h pts / en d nextd) (setq en (handent h) d (entget en)) (if (and (= (cdr (assoc 0 d)) "LWPOLYLINE") (= (cdr (assoc 8 d)) "JMD") (= (cdr (assoc 90 d)) (length pts)) (= 1 (logand 1 (cdr (assoc 70 d))))) (progn (setq nextd (mapcar '(lambda (v) (if (= (car v) 10) (progn (setq v (cons 10 (car pts)) pts (cdr pts)) v) v)) d)) (if (entmod nextd) (setq ok (1+ ok)) (setq bad (1+ bad)))) (setq bad (1+ bad))))''']
    for handle, points in updates.items():
        vertices = " ".join(f"({x:.8f} {y:.8f})" for x,y in points)
        code.append(f'(move-wall "{handle}" \'({vertices}))')
    target = stage/"walls.dwg"
    if target.exists():
        raise FileExistsError(target)
    with (stage/"revision.dwg").open("rb") as original:
        signature = original.read(6)
    formats = {b"AC1027":"2013", b"AC1032":"2018"}
    fmt = formats[signature]
    code.extend([f'(if (and (= bad 0) (= ok {len(updates)})) (command "_.SAVEAS" "{fmt}" "{target.as_posix()}"))', '_.QUIT', '_N'])
    run(stage,"apply_walls","\n".join(code))
    if not target.exists():
        raise RuntimeError("AutoCAD did not create the revised DWG")
    with target.open("rb") as saved:
        if saved.read(6) != signature:
            raise ValueError("Revision has a different DWG file format")
    inspect(stage,"reopened")

    def contents(name):
        lines = (stage/(name+".tsv")).read_bytes().splitlines()
        fixed = []
        coords = {}
        for line in lines:
            if line.startswith(b"V\t"):
                _, h, x, y = line.split(b"\t")
                coords.setdefault(h.decode(), []).append((float(x),float(y)))
            else:
                fixed.append(line)
        return Counter(fixed), coords

    before,bv = contents("source")
    after,av = contents("reopened")
    if before!=after or bv.keys()!=av.keys():
        raise ValueError("Entity handles, layers, text, or curve metadata changed")
    for h, points in bv.items():
        expected = updates.get(h,points)
        if not np.allclose(av[h],expected,rtol=0,atol=2e-7):
            raise ValueError("DWG readback mismatch: "+h)
    print("Native DWG reopened: all model-space handles, text anchors and JMD coordinates verified.",flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path, help="ASCII temporary path holding the private revision.dwg copy")
    parser.add_argument("--inspect-source", action="store_true")
    args = parser.parse_args()
    if args.inspect_source:
        inspect(args.stage,"source")
    else:
        revise(args.stage)
