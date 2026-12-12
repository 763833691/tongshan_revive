"""Read exact text attachments and building vertices with AutoCAD Core Console."""
from pathlib import Path
from collections import defaultdict
import shutil
import stat
from ezdxf.tools.text import plain_mtext
from write_cad_revision import run


def extract(stage, name, drawing):
    stage.mkdir(exist_ok=True, parents=True)
    p = stage / (name + ".dwg")
    out = stage / (name + ".tsv")
    if p.exists():
        raise FileExistsError(p)
    shutil.copyfile(drawing, p)
    p.chmod(stat.S_IREAD)
    dump = r'''
    (defun dump-entity (d / h ty ly raw g)
      (setq h (cdr (assoc 5 d)) ty (cdr (assoc 0 d)) ly (cdr (assoc 8 d)))
      (write-line (strcat "E\t" h "\t" ty "\t" ly) f)
      (cond
        ((member ty '("MTEXT" "TEXT"))
           (setq raw "")
           (foreach g d (if (member (car g) '(1 3)) (setq raw (strcat raw (cdr g)))))
           (write-line (strcat "T\t" h "\t" (pointstr (cdr (assoc 10 d))) "\t"
             (if (assoc 11 d) (pointstr (cdr (assoc 11 d))) "0\t0") "\t"
             (itoa (if (assoc 72 d) (cdr (assoc 72 d)) 0)) "\t"
             (itoa (if (assoc 73 d) (cdr (assoc 73 d)) 0)) "\t" raw) f))
        ((and (= ty "LWPOLYLINE") (= ly "JMD"))
           (foreach g d (if (= (car g) 10)
             (write-line (strcat "V\t" h "\t" (pointstr (cdr g))) f))))))
    '''
    commands = [
        f'(setq f (open "{out.as_posix()}" "w") ss (ssget "_X" (list (cons 410 "Model"))) idx 0)',
        r'(defun pointstr (p) (strcat (rtos (car p) 2 8) "\t" (rtos (cadr p) 2 8)))',
        " ".join(dump.splitlines()),
        "(repeat (sslength ss) (dump-entity (entget (ssname ss idx))) (setq idx (1+ idx)))",
        "(close f)", "_.QUIT", "_N",
    ]
    run(stage, "dump_"+name, "\n".join(commands), p.name)

    return out


def read(path):
    labels, vertices = {}, defaultdict(list)
    with path.open(encoding="gb18030") as stream:
        for line in stream:
            fields = line.rstrip("\r\n").split("\t")
            if len(fields)<2:
                continue
            tag, h = fields[:2]
            if tag == "E":
                kind, layer = fields[2:4]
            elif tag == "T" and layer == "门牌号":
                x,y,ax,ay = map(float,fields[2:6])
                if kind=="TEXT" and (int(fields[6]) or int(fields[7])) and (ax or ay):
                    x,y = ax,ay
                labels[h] = (plain_mtext("\t".join(fields[8:])).strip(), x, y)
            elif tag=="V" and layer=="JMD" and kind=="LWPOLYLINE":
                vertices[h].append(tuple(map(float,fields[2:4])))
    return labels,vertices
