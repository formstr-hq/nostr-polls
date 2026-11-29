import React, { useEffect, useMemo, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
  useTheme,
} from "@mui/material";
import type { Chess, PieceSymbol, Square } from "chess.js";
import type { ChessColor } from "./engine";
import { isPromotionMove } from "./engine";

const GLYPHS: Record<PieceSymbol, string> = {
  k: "♚",
  q: "♛",
  r: "♜",
  b: "♝",
  n: "♞",
  p: "♟",
};

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];
const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"];

export interface ChessBoardProps {
  chess: Chess;
  /** Which side sits at the bottom. Defaults to white. */
  orientation?: ChessColor;
  /** Called with a UCI move (e2e4 / e7e8q) after a legal click sequence. */
  onMove?: (uci: string) => void;
  /** When true, no clicks are accepted. */
  disabled?: boolean;
  /** Only pieces of this colour can be picked up. Defaults to the side to move. */
  movableColor?: ChessColor | null;
  /** Highlight the previous move. */
  lastMove?: { from: string; to: string } | null;
}

export default function ChessBoard({
  chess,
  orientation = "w",
  onMove,
  disabled = false,
  movableColor,
  lastMove,
}: ChessBoardProps) {
  const theme = useTheme();
  const [selected, setSelected] = useState<Square | null>(null);
  const [promotion, setPromotion] = useState<{ from: Square; to: Square } | null>(null);
  const fen = chess.fen();

  useEffect(() => {
    setSelected(null);
    setPromotion(null);
  }, [fen]);

  const board = chess.board();
  const turn = chess.turn() as ChessColor;
  const allowedColor = movableColor ?? turn;
  const canMove = !disabled && Boolean(onMove);

  const legalTargets = useMemo(() => {
    if (!selected) return new Map<Square, boolean>();
    const map = new Map<Square, boolean>();
    for (const move of chess.moves({ square: selected, verbose: true })) {
      map.set(move.to, Boolean(move.captured));
    }
    return map;
  }, [chess, selected, fen]); // eslint-disable-line react-hooks/exhaustive-deps

  const checkSquare = useMemo(() => {
    if (!chess.isCheck()) return null;
    const kingColor = chess.turn();
    for (const row of board) {
      for (const piece of row) {
        if (piece && piece.type === "k" && piece.color === kingColor) {
          return piece.square;
        }
      }
    }
    return null;
  }, [chess, fen, board]); // eslint-disable-line react-hooks/exhaustive-deps

  const tryMove = (from: Square, to: Square) => {
    if (!onMove || !canMove) return;
    if (isPromotionMove(chess, from, to)) {
      setPromotion({ from, to });
      return;
    }
    onMove(`${from}${to}`);
    setSelected(null);
  };

  const onSquareClick = (square: Square) => {
    if (!canMove) return;
    const piece = chess.get(square);
    if (selected) {
      if (square === selected) {
        setSelected(null);
        return;
      }
      if (legalTargets.has(square)) {
        tryMove(selected, square);
        return;
      }
    }
    if (piece && piece.color === allowedColor) {
      setSelected(square);
      return;
    }
    setSelected(null);
  };

  const choosePromotion = (piece: PieceSymbol) => {
    if (!promotion) return;
    onMove?.(`${promotion.from}${promotion.to}${piece}`);
    setPromotion(null);
    setSelected(null);
  };

  const light = theme.palette.mode === "dark" ? "#8d8a7d" : "#ead9b8";
  const dark = theme.palette.mode === "dark" ? "#5d5a50" : "#a97c55";
  const rows = orientation === "w" ? RANKS : [...RANKS].reverse();
  const cols = orientation === "w" ? FILES : [...FILES].reverse();
  const squareByCoordinate = new Map<string, NonNullable<ReturnType<Chess["get"]>>>();
  for (const row of board) {
    for (const piece of row) {
      if (piece) squareByCoordinate.set(piece.square, piece);
    }
  }

  return (
    <Box
      sx={{
        width: "100%",
        maxWidth: 560,
        mx: "auto",
        containerType: "inline-size",
      }}
    >
      <Box
        sx={{
          position: "relative",
          width: "100%",
          aspectRatio: "1 / 1",
          borderRadius: "14px",
          overflow: "hidden",
          boxShadow: "0 8px 28px rgba(0,0,0,0.18)",
          border: "1px solid",
          borderColor: "divider",
          userSelect: "none",
          touchAction: "manipulation",
        }}
      >
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            display: "grid",
            gridTemplateColumns: "repeat(8, minmax(0, 1fr))",
            gridTemplateRows: "repeat(8, minmax(0, 1fr))",
          }}
        >
          {rows.map((rank, rowIndex) =>
            cols.map((file, colIndex) => {
              const square = `${file}${rank}` as Square;
              const piece = squareByCoordinate.get(square);
              const isLight = (rowIndex + colIndex) % 2 === 0;
              const isSelected = selected === square;
              const isTarget = legalTargets.has(square);
              const isCapture = legalTargets.get(square) === true;
              const isLastFrom = lastMove?.from === square;
              const isLastTo = lastMove?.to === square;
              const isCheck = checkSquare === square;

              return (
                <Box
                  key={square}
                  onClick={() => onSquareClick(square)}
                  sx={{
                    position: "relative",
                    minWidth: 0,
                    minHeight: 0,
                    bgcolor: isLight ? light : dark,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: canMove ? "pointer" : "default",
                    outline: isSelected ? "3px solid rgba(255,215,0,0.95)" : "none",
                    outlineOffset: "-3px",
                    boxShadow:
                      isLastFrom || isLastTo
                        ? "inset 0 0 0 999px rgba(255,215,0,0.22)"
                        : isCheck
                        ? "inset 0 0 0 999px rgba(220,40,40,0.35)"
                        : "none",
                  }}
                >
                  {piece && (
                    <Typography
                      component="span"
                      sx={{
                        fontSize: "clamp(18px, 9.4cqw, 56px)",
                        lineHeight: 1,
                        color: piece.color === "w" ? "#ffffff" : "#171717",
                        textShadow:
                          piece.color === "w"
                            ? "0 1px 2px rgba(0,0,0,0.65), 0 0 1px rgba(0,0,0,0.9)"
                            : "0 1px 1px rgba(255,255,255,0.28)",
                        transform: "translateY(-1px)",
                        pointerEvents: "none",
                      }}
                    >
                      {GLYPHS[piece.type]}
                    </Typography>
                  )}

                  {isTarget && !isCapture && (
                    <Box
                      sx={{
                        position: "absolute",
                        width: "26%",
                        height: "26%",
                        borderRadius: "50%",
                        bgcolor: "rgba(20,20,20,0.28)",
                        pointerEvents: "none",
                      }}
                    />
                  )}
                  {isTarget && isCapture && (
                    <Box
                      sx={{
                        position: "absolute",
                        inset: "4%",
                        borderRadius: "50%",
                        border: "4px solid rgba(20,20,20,0.32)",
                        pointerEvents: "none",
                      }}
                    />
                  )}

                  {colIndex === 0 && (
                    <Typography
                      sx={{
                        position: "absolute",
                        top: 2,
                        left: 3,
                        fontSize: "clamp(7px, 1.7cqw, 10px)",
                        fontWeight: 700,
                        color: isLight ? "rgba(80,50,20,0.65)" : "rgba(255,255,255,0.65)",
                        pointerEvents: "none",
                      }}
                    >
                      {rank}
                    </Typography>
                  )}
                  {rowIndex === 7 && (
                    <Typography
                      sx={{
                        position: "absolute",
                        bottom: 2,
                        right: 3,
                        fontSize: "clamp(7px, 1.7cqw, 10px)",
                        fontWeight: 700,
                        color: isLight ? "rgba(80,50,20,0.65)" : "rgba(255,255,255,0.65)",
                        pointerEvents: "none",
                      }}
                    >
                      {file}
                    </Typography>
                  )}
                </Box>
              );
            })
          )}
        </Box>
      </Box>

      <Dialog open={promotion !== null} onClose={() => setPromotion(null)}>
        <DialogTitle sx={{ pb: 1 }}>Promote pawn to…</DialogTitle>
        <DialogContent>
          <Stack direction="row" spacing={1}>
            {(["q", "r", "b", "n"] as PieceSymbol[]).map((piece) => (
              <Button
                key={piece}
                variant="outlined"
                onClick={() => choosePromotion(piece)}
                sx={{ fontSize: 30, minWidth: 64, height: 64, lineHeight: 1 }}
                aria-label={`Promote to ${piece}`}
              >
                {GLYPHS[piece]}
              </Button>
            ))}
          </Stack>
        </DialogContent>
      </Dialog>
    </Box>
  );
}
