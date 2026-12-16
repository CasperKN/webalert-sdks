import { uploadDirectory } from './dir'

const HELP = `Uploads the source maps of a built website to Webalert, so its errors show your own code.

  webalert-sourcemaps <directory> [options]

  --release <version>   The version you build, as you give it to webalert.init()
  --keep                Leave the source maps in the directory
  --strict              End with an error when they could not be uploaded
  --key <key>           The upload key. Better set WEBALERT_UPLOAD_KEY, which other people on the machine do not see

The upload key is made in the app's settings in Webalert.`

async function main(args: string[]): Promise<number> {
  const options: Record<string, any> = {}
  const dirs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const [name, given] = args[i].split(/=(.*)/s)
    if (name === '--help' || name === '-h') {
      console.log(HELP)
      return 0
    }
    if (name === '--keep' || name === '--strict') options[name.slice(2)] = true
    else if (['--release', '--key', '--url'].includes(name)) {
      const value = given ?? args[++i]
      if (!value) {
        console.error(`${name} needs a value`)
        return 2
      }
      options[name.slice(2)] = value
    } else if (name.startsWith('-')) {
      console.error(`Unknown option ${name}\n\n${HELP}`)
      return 2
    } else dirs.push(args[i])
  }
  if (dirs.length !== 1) {
    console.error(HELP)
    return 2
  }
  await uploadDirectory(dirs[0], options)
  return 0
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}, (error) => {
  console.error((error as Error).message)
  process.exitCode = 1
})
