import copy
import importlib.util
import unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('config_release',Path(__file__).with_name('projector-config-release.py'))
config=importlib.util.module_from_spec(spec)
spec.loader.exec_module(config)

class ProjectorConfig(unittest.TestCase):
    def fixture(self):
        before={'properties':{'configuration':{'secrets':[{'name':'existing','keyVaultUrl':'fixture'}]},'template':{'containers':[{'name':'api','image':'same','env':[{'name':'LINE_CHANNEL_ID','value':'same'}]}]}}}
        after=copy.deepcopy(before)
        after['properties']['configuration']['secrets'].append({'name':'projector-config','keyVaultUrl':'projector-fixture'})
        after['properties']['template']['containers'][0]['env'].append({'name':'HHC_PROJECTOR_CONFIG','secretRef':'projector-config'})
        return before,after
    def test_enable_disable_only(self):
        before,after=self.fixture()
        config.only_projector_change(before,after,True)
        disabled=copy.deepcopy(after)
        disabled['properties']['template']['containers'][0]['env'].pop()
        config.only_projector_change(after,disabled,False)
        config.only_projector_change(disabled,after,True)
        with self.assertRaises(ValueError):config.only_projector_change(after,before,False)
        for mutate in (lambda resource:resource['properties']['template']['containers'][0].update(image='wrong'), lambda resource:resource['properties']['configuration']['secrets'][0].update(keyVaultUrl='other'), lambda resource:resource['properties']['template']['containers'][0]['env'][0].update(value='changed')):
            wrong=copy.deepcopy(after);mutate(wrong)
            with self.assertRaises(ValueError): config.only_projector_change(before,wrong,True)
        with self.assertRaises(ValueError):config.only_projector_change(before,before,True)

if __name__=='__main__':unittest.main()
