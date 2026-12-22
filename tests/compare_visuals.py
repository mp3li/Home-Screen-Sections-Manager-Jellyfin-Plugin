"""Compare original and current plugin component captures without changing the checkout."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

repo = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--baseline-ref', default='f97e848')
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
baseline_commit = subprocess.check_output(['git', 'rev-parse', args.baseline_ref], cwd=repo, text=True).strip()
sources = [
    'Home Screen Sections Manager/Web/homeScreenClient.js',
    'Home Screen Sections Manager/Web/homeScreenClient.css',
    'Home Screen Sections Manager/Web/mediaBar.html',
    'Home Screen Sections Manager/Configuration/configPage.html',
    'Home Screen Sections Manager/Api/HomeScreenClientController.cs',
]
with tempfile.TemporaryDirectory(prefix='hssm-original-render-') as temporary:
    original = Path(temporary)
    for path in sources:
        target = original / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(subprocess.check_output(['git', 'show', baseline_commit + ':' + path], cwd=repo))

    def capture(role):
        output = args.output.resolve() / role
        output.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, HSSM_TEST_SOURCE_ROOT=str(original if role == 'original' else repo), HSSM_VISUAL_OUTPUT=str(output), PYTHONDONTWRITEBYTECODE='1')
        with (output / 'contracts.log').open('w') as log:
            for script in ['browser_contract.py', 'dashboard_contract.py']:
                subprocess.run([sys.executable, str(repo / 'tests' / script)], env=env, cwd=repo, stdout=log, stderr=subprocess.STDOUT, check=True)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(capture, ['original', 'updated']))

    results = []
    for name in ['regular-row.png', 'ranked-row.png', 'dashboard-tabs.png']:
        before = (args.output / 'original' / name).read_bytes()
        after = (args.output / 'updated' / name).read_bytes()
        result = {'capture': name, 'identical': before == after, 'baseline_sha256': hashlib.sha256(before).hexdigest(), 'updated_sha256': hashlib.sha256(after).hexdigest()}
        results.append(result)
        print(('IDENTICAL ' if result['identical'] else 'DIFFERENT ') + name)
    (args.output / 'comparison.json').write_text(json.dumps({'baseline_commit': baseline_commit, 'comparisons': results}, indent=2))
    assert all(result['identical'] for result in results), 'Visual difference: inspect the saved captures'
