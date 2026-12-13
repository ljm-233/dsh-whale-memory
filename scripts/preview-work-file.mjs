import { parseArgs } from 'node:util'
import { previewWorkFile } from '../lib/domain/work-catalog-find.mjs'

const usage = 'Usage: node scripts/preview-work-file.mjs --root ABSOLUTE_ROOT --in WORK_SUBDIR [--in WORK_SUBDIR] --name BASENAME.md [--previous RELATIVE_PATH]'
try {
  const { values } = parseArgs({options:{
    root:{type:'string'}, in:{type:'string',multiple:true}, name:{type:'string'}, previous:{type:'string'}, help:{type:'boolean'},
  }})
  if (values.help) console.log(usage)
  else console.log(JSON.stringify(previewWorkFile({root:values.root,scopes:values.in,name:values.name,previous:values.previous}),null,2))
} catch (error) {
  console.error(error.message + '\n' + usage)
  process.exitCode = 2
}
