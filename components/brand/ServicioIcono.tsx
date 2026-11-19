import { Scissors } from "lucide-react";
import { cn } from "@/lib/utils";

export type ServicioIconoTipo =
  | "corte"
  | "corte-barba"
  | "largo"
  | "barba"
  | "generico";

/**
 * Deduce el ícono a partir del nombre del servicio. Los servicios se cargan
 * desde el admin y no tienen un campo de ícono, así que matcheamos por palabras
 * clave; lo que no matchea cae en la tijera genérica.
 */
export function tipoDeIconoServicio(nombre: string): ServicioIconoTipo {
  const n = nombre
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

  const barba = /barba|afeit|perfilad/.test(n);
  const corte = /corte|pelo|cabello/.test(n);
  const largo = /largo|medio|melena/.test(n);

  if (barba) return corte ? "corte-barba" : "barba";
  if (largo) return "largo";
  if (corte) return "corte";
  return "generico";
}

const CARA = (
  <path
    d="M14 22C14 12 34 12 34 22V26C34 34 29 40.5 24 40.5C19 40.5 14 34 14 26Z"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinejoin="round"
  />
);

const OREJAS = (
  <path
    d="M14 23.5C11.4 23.5 11.4 29 14 29M34 23.5C36.6 23.5 36.6 29 34 29"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinecap="round"
  />
);

const PELO_CORTO = (
  <path
    d="M13.2 23C12 12.5 17.5 7.5 24.5 7.5C31.5 7.5 36 12.5 34.8 23C33.8 19.5 32 17.6 29 17.6H20.5C17 17.6 14.6 19.5 13.2 23Z"
    fill="currentColor"
  />
);

const PELO_LARGO = (
  <path
    d="M24 6.5C15 6.5 9.5 12.5 9.5 22.5V36C9.5 38.5 8.8 40 7.8 41.2C11.2 41.6 14.6 40.8 16.8 38.6C14.9 35 14 30.6 14 26V25C14.6 20 19 17 24 16C29 17 33.4 20 34 25V26C34 30.6 33.1 35 31.2 38.6C33.4 40.8 36.8 41.6 40.2 41.2C39.2 40 38.5 38.5 38.5 36V22.5C38.5 12.5 33 6.5 24 6.5Z"
    fill="currentColor"
  />
);

const BARBA = (
  <path
    d="M13.6 26.5C13.6 35 19 41.5 24 41.5C29 41.5 34.4 35 34.4 26.5C33.4 29.6 31 31 28.4 30.4C26.8 30 25.4 29.4 24 29.4C22.6 29.4 21.2 30 19.6 30.4C17 31 14.6 29.6 13.6 26.5ZM21 33.6H27C26.4 34.8 25.3 35.3 24 35.3C22.7 35.3 21.6 34.8 21 33.6Z"
    fill="currentColor"
    fillRule="evenodd"
  />
);

type Props = {
  nombre: string;
  /** Lado del ícono en px. */
  size?: number;
  className?: string;
};

/**
 * Silueta chica que muestra de un vistazo qué incluye el servicio (pelo corto,
 * con barba, pelo largo). Es decorativa: el nombre del servicio va al lado.
 */
export function ServicioIcono({ nombre, size = 40, className }: Props) {
  const tipo = tipoDeIconoServicio(nombre);

  if (tipo === "generico") {
    return (
      <Scissors
        aria-hidden
        width={size * 0.6}
        height={size * 0.6}
        strokeWidth={1.5}
        className={cn("shrink-0", className)}
      />
    );
  }

  return (
    <svg
      aria-hidden
      viewBox="5 5 38 38"
      width={size}
      height={size}
      className={cn("shrink-0", className)}
    >
      {CARA}
      {tipo !== "largo" ? OREJAS : null}
      {tipo === "corte" || tipo === "corte-barba" ? PELO_CORTO : null}
      {tipo === "largo" ? PELO_LARGO : null}
      {tipo === "corte-barba" || tipo === "barba" ? BARBA : null}
    </svg>
  );
}
