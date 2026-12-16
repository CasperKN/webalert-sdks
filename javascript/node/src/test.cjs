#!/usr/bin/env node
// npx @webalert/node <address>: send a test error and say what happened.
const webalert = require('./index.cjs')

class WebalertTestError extends Error {
  get name() { return 'WebalertTestError' }
}

async function main(args) {
  if (args.length > 1 || args[0] === '-h' || args[0] === '--help') {
    console.log('npx @webalert/node <address>: send a test error and say what happened.')
    return 2
  }
  webalert.init(args[0])
  if (!webalert.capture(new WebalertTestError('This is a test from npx @webalert/node'))) {
    // A wrong address was said by init()
    if (!args.length && !process.env.WEBALERT_ERRORS) {
      console.log("Give the address Webalert showed when you added your app, or set WEBALERT_ERRORS.\nIt looks like https://<key>@errors.web-alert.io/<app id>")
    }
    return 2
  }
  await webalert.flush(10_000)
  const answer = webalert._answer()
  if (answer === 202) {
    console.log('Sent. It shows up in Webalert within a few seconds.')
    return 0
  }
  if (!answer) console.log('There was no answer from Webalert. Can this machine reach the address?')
  // The rest were said, with why, when the answer came
  else if (answer === 404 || answer === 408 || answer === 429 || answer >= 500) console.log(`Webalert answered ${answer}. Try again in a moment.`)
  return 1
}
main(process.argv.slice(2)).then((code) => process.exit(code))
