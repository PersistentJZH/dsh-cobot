import { startSession, commands } from './session.js'
import { mountPhone } from './Phone'

mountPhone(startSession, commands)
